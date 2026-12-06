#!/usr/bin/env python3

import argparse
import gc
import json
import os
import ast
import re
import sys
import tempfile
from contextlib import redirect_stdout
from pathlib import Path
from typing import Any

# A local model path must never fall back to a Hugging Face download.
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")


DEFAULT_PROMPT = "Multi page parsing."
PROTOCOL_VERSION = "jsonl-v1"
MODEL_CACHE: dict[str, tuple[Any, Any]] = {}


class ProtocolError(Exception):
    pass


def emit(payload: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def resolve_local_path(value: str, *, must_exist: bool = True) -> Path:
    if not isinstance(value, str) or not value.strip():
        raise ProtocolError("model_path must be a non-empty local path.")

    path_text = value.strip()
    path = Path(path_text).expanduser()
    if not path.is_absolute():
        path = Path.cwd() / path
    path = path.resolve()

    if must_exist:
        if not path.exists():
            raise ProtocolError(f"Local model path does not exist: {path}")
        if not path.is_dir():
            raise ProtocolError(f"Local model path is not a directory: {path}")

    return path


def resolve_image_path(value: str) -> str:
    path = resolve_local_path(value, must_exist=False)
    if not path.is_file():
        raise ProtocolError(f"Image path is not a file: {path}")
    return str(path)


def render_pdf_pages(pdf_path: str, output_dir: str) -> list[str]:
    try:
        import fitz
    except ImportError as error:
        raise ProtocolError(
            "PDF support is unavailable because PyMuPDF is not installed."
        ) from error

    path = resolve_local_path(pdf_path, must_exist=False)
    if not path.is_file():
        raise ProtocolError(f"PDF path is not a file: {path}")

    try:
        document = fitz.open(str(path))
    except Exception as error:
        raise ProtocolError(
            f"Could not open PDF {path}: {error.__class__.__name__}: {error}"
        ) from error

    rendered: list[str] = []
    try:
        if getattr(document, "needs_pass", False):
            raise ProtocolError(f"PDF is password-protected: {path}")

        page_count = int(getattr(document, "page_count", 0))
        if page_count <= 0:
            raise ProtocolError(f"PDF contains no pages: {path}")

        output_path = Path(output_dir)
        output_path.mkdir(parents=True, exist_ok=True)

        for page_index in range(page_count):
            page = document.load_page(page_index)
            pixmap = page.get_pixmap(matrix=fitz.Matrix(2.0, 2.0), alpha=False)
            page_path = output_path / f"{path.stem}-page-{page_index + 1:04d}.png"
            pixmap.save(str(page_path))
            if not page_path.is_file():
                raise ProtocolError(f"Could not render PDF page {page_index + 1}: {path}")
            rendered.append(str(page_path.resolve()))
    except ProtocolError:
        raise
    except Exception as error:
        raise ProtocolError(
            f"Could not render PDF {path}: {error.__class__.__name__}: {error}"
        ) from error
    finally:
        close = getattr(document, "close", None)
        if callable(close):
            close()

    return rendered


def expand_document_inputs(paths: list[str], output_dir: str) -> list[str]:
    expanded: list[str] = []
    for value in paths:
        if not isinstance(value, str) or not value.strip():
            raise ProtocolError("Each document path must be a non-empty string.")

        path = resolve_local_path(value, must_exist=False)
        if not path.is_file():
            raise ProtocolError(f"Document path is not a file: {path}")

        if path.suffix.lower() == ".pdf":
            expanded.extend(render_pdf_pages(str(path), output_dir))
        else:
            expanded.append(resolve_image_path(str(path)))
    return expanded


def build_preview_pages(paths: list[str], output_dir: str) -> tuple[list[str], list[dict[str, Any]]]:
    expanded: list[str] = []
    previews: list[dict[str, Any]] = []

    for input_index, value in enumerate(paths):
        if not isinstance(value, str) or not value.strip():
            raise ProtocolError("Each document path must be a non-empty string.")

        path = resolve_local_path(value, must_exist=False)
        if not path.is_file():
            raise ProtocolError(f"Document path is not a file: {path}")

        if path.suffix.lower() == ".pdf":
            pdf_output_dir = str(Path(output_dir) / f"input-{input_index + 1}")
            page_paths = render_pdf_pages(str(path), pdf_output_dir)
            expanded.extend(page_paths)
            for page_index, page_path in enumerate(page_paths, start=1):
                previews.append(
                    {
                        "page": len(previews) + 1,
                        "source_path": str(path),
                        "preview_path": page_path,
                        "source_page": page_index,
                    }
                )
        else:
            page_path = resolve_image_path(str(path))
            expanded.append(page_path)
            previews.append(
                {
                    "page": len(previews) + 1,
                    "source_path": page_path,
                    "preview_path": page_path,
                    "source_page": 1,
                }
            )

    return expanded, previews


def parse_coordinate_values(value: str) -> list[list[float]]:
    text = value.strip().replace("，", ",").replace("、", ",")
    try:
        parsed = ast.literal_eval(text)
    except (SyntaxError, ValueError):
        parsed = None

    boxes: list[list[float]] = []
    if isinstance(parsed, (list, tuple)):
        if (
            len(parsed) >= 4
            and all(isinstance(item, (int, float)) for item in parsed)
        ):
            boxes.append([float(item) for item in parsed[:4]])
        else:
            for box in parsed:
                if (
                    isinstance(box, (list, tuple))
                    and len(box) >= 4
                    and all(isinstance(item, (int, float)) for item in box)
                ):
                    boxes.append([float(item) for item in box[:4]])

    if not boxes:
        numbers = re.findall(r"-?\d+(?:\.\d+)?", text)
        for index in range(0, len(numbers) - 3, 4):
            boxes.append([float(item) for item in numbers[index:index + 4]])
    return boxes


def normalize_coordinate_box(box: list[float]) -> dict[str, float]:
    x1, y1, x2, y2 = box
    left = max(0.0, min(999.0, min(x1, x2)))
    top = max(0.0, min(999.0, min(y1, y2)))
    right = max(0.0, min(999.0, max(x1, x2)))
    bottom = max(0.0, min(999.0, max(y1, y2)))
    return {
        "x": left / 999.0 * 100.0,
        "y": top / 999.0 * 100.0,
        "width": max(0.0, (right - left) / 999.0 * 100.0),
        "height": max(0.0, (bottom - top) / 999.0 * 100.0),
    }


def parse_ocr_structure(raw_text: str) -> dict[str, Any]:
    if not isinstance(raw_text, str):
        return {"text": "", "blocks": [], "pages": []}

    page_pattern = re.compile(r"<\s*/?\s*PAGE(?:\s*\d*)?\s*>", re.I)
    fork_pattern = re.compile(r"<\s*/?\s*FORK\s*>", re.I)
    merge_pattern = re.compile(r"<\s*/?\s*MERGE\s*>", re.I)
    level_pattern = re.compile(r"<\s*/?\s*LEVEL\s*(\d*)\s*[>}]?", re.I)
    stray_pattern = re.compile(
        r"<[|｜]/?[A-Za-z_][A-Za-z0-9_]*[|｜]>"
        r"|<\s*image\s*>"
        r"|<\s*/?\s*PAGE(?:\s*\d*)?\s*>"
        r"|<\s*/?\s*BLOCK\s*>"
        r"|<\s*/?\s*FORK\s*>"
        r"|<\s*/?\s*LEVEL\s*\d*\s*[>}]?"
        r"|<\s*/?\s*MERGE\s*>",
        re.I,
    )

    block_pattern = re.compile(
        r"<\s*BLOCK\s*>\s*([A-Za-z_][A-Za-z0-9_]*)",
        re.I,
    )
    legacy_marker_pattern = re.compile(
        r"<\|ref\|>\s*(.*?)\s*<\|/ref\|>"
        r"<\|det\|>\s*(.*?)\s*<\|/det\|>",
        re.I | re.DOTALL,
    )
    legacy_det_pattern = re.compile(
        r"<\|det\|>\s*([A-Za-z_][A-Za-z0-9_]*)"
        r"\s*(\[[^\]]+\])\s*<\|/det\|>",
        re.I | re.DOTALL,
    )

    image_labels = {"image", "figure", "picture", "img", "chart", "seal"}
    noise_content = {"[non-text]", "[unreadable]", "[image]", "[figure]"}
    chain_types = {"text", "table"}

    def base_type(label: str) -> str:
        for prefix in ("append_", "cross_"):
            if label.startswith(prefix):
                return label[len(prefix):]
        return label

    def clean_content(content: str) -> str:
        content = merge_pattern.sub("", content)
        content = fork_pattern.sub("", content)
        content = stray_pattern.sub("", content)
        content = re.sub(
            r"\n\s*\[\s*-?\d+(?:\s*[,，]\s*-?\d+){3,}[^\]]*\]\s*$",
            "",
            content,
        )
        content = re.sub(r"\n{3,}", "\n\n", content)
        content = re.sub(r"[ \t]+\n", "\n", content)
        return content.strip()

    def extract_rows(fragment: str) -> list[str]:
        return re.findall(r"<tr\b[^>]*>.*?</tr>", fragment, re.I | re.S)

    def row_key(row: str) -> tuple[int, str]:
        text = re.sub(r"<[^>]+>", " ", row)
        text = "".join(
            chr(ord(char) - 0xFEE0)
            if "\uFF01" <= char <= "\uFF5E"
            else char
            for char in text
        )
        cell_count = len(re.findall(r"<t[hd]\b", row, re.I))
        return cell_count, "".join(text.split()).lower()

    def merge_table_fragments(fragments: list[str]) -> str:
        fragments = [fragment.strip() for fragment in fragments if fragment.strip()]
        if not fragments:
            return ""
        if len(fragments) == 1:
            return fragments[0]

        base_rows = extract_rows(fragments[0])
        if not base_rows:
            return "\n\n".join(fragments)

        output_rows = list(base_rows)
        base_keys = [row_key(row) for row in base_rows]
        extra: list[str] = []
        for fragment in fragments[1:]:
            rows = extract_rows(fragment)
            if not rows:
                extra.append(fragment.strip())
                continue
            skip = 0
            for row in rows[:5]:
                if skip < len(base_keys) and row_key(row) == base_keys[skip]:
                    skip += 1
                else:
                    break
            output_rows.extend(rows[skip:])

        table_open = re.search(r"<table\b[^>]*>", fragments[0], re.I)
        opening = table_open.group(0) if table_open else "<table>"
        merged = opening + "".join(output_rows) + "</table>"
        if extra:
            merged += "\n\n" + "\n\n".join(extra)
        return merged

    def fix_span_attributes(content: str) -> str:
        def replace_span(match: re.Match[str]) -> str:
            name = match.group(1)
            value = match.group(2)
            try:
                int(value)
                return match.group(0)
            except ValueError:
                number = re.search(r"\d+", value)
                return f'{name}="{number.group(0) if number else "1"}"'

        return re.sub(
            r'\b(colspan|rowspan)\s*=\s*"([^"]*)"',
            replace_span,
            content,
            flags=re.I,
        )

    def fix_bare_blocks(text: str) -> str:
        base_labels = {
            "text",
            "title",
            "header",
            "footer",
            "page_number",
            "image",
            "figure",
            "picture",
            "chart",
            "seal",
            "table",
            "image_caption",
            "image_footnote",
            "page_footnote",
            "equation",
            "formula",
            "ref_text",
            "aside_text",
            "algorithm",
        }
        bare_labels = base_labels | {
            f"{prefix}{label}"
            for prefix in ("cross_", "append_")
            for label in base_labels
        }
        bare_pattern = re.compile(
            r"(?:(?<=<FORK>)|(?<=<PAGE>)|(?<=\n)|^)"
            r"(?:<[|｜]\s*det\s*[|｜]>)?"
            r"("
            r"[A-Za-z_][A-Za-z0-9_]*"
            r"(?:\s*<\s*/?\s*LEVEL\s*\d*\s*[>}]?)?\s*"
            r"\[\s*-?\d+(?:\s*[,，]\s*-?\d+){3,}[^\]]*\]"
            r")",
            re.I,
        )

        def replace(match: re.Match[str]) -> str:
            declaration = match.group(1)
            label_match = re.match(r"[A-Za-z_][A-Za-z0-9_]*", declaration)
            if not label_match:
                return match.group(0)
            if label_match.group(0).lower() not in bare_labels:
                return match.group(0)
            return f"<BLOCK>{declaration}"

        text = bare_pattern.sub(replace, text)
        return re.sub(r"\n\s*<FORK>\s*(?=<BLOCK>)", "\n", text, flags=re.I)

    text = fix_bare_blocks((raw_text or "").strip())
    if text.startswith("```markdown"):
        text = text[len("```markdown"):].strip()
    if text.endswith("```"):
        text = text[:-3].strip()

    segments = page_pattern.split(text)
    if segments and not segments[0].strip():
        segments = segments[1:]
    if not segments:
        segments = [text]

    document_blocks: list[dict[str, Any]] = []
    page_texts: list[str] = []

    for page_index, segment in enumerate(segments, start=1):
        if not segment.strip():
            page_texts.append("")
            continue

        matches: list[tuple[int, int, str, int | None, str | None, str]] = []

        for match in block_pattern.finditer(segment):
            label = match.group(1).strip().lower()
            level = None
            box_text = None
            fork_match = fork_pattern.search(segment, match.end())
            if fork_match:
                header = segment[match.end():fork_match.start()]
                declaration_end = fork_match.end()
            else:
                header = segment[match.end():]
                declaration_end = match.end()
            level_match = level_pattern.search(header)
            if level_match:
                level_value = level_match.group(1)
                level = int(level_value) if level_value.isdigit() else None
            box_start = header.find("[")
            box_end = header.find("]", box_start + 1) if box_start >= 0 else -1
            box_text = header[box_start:box_end + 1] if box_start >= 0 and box_end >= 0 else None
            matches.append((match.start(), declaration_end, label, level, box_text, "modern"))

        for match in legacy_marker_pattern.finditer(segment):
            label = match.group(1).strip().lower()
            matches.append((match.start(), match.end(), label, None, match.group(2), "legacy"))

        for match in legacy_det_pattern.finditer(segment):
            if any(match.start() >= start and match.end() <= end for start, end, *_ in matches):
                continue
            label = match.group(1).strip().lower()
            matches.append((match.start(), match.end(), label, None, match.group(2), "legacy-det"))

        matches.sort(key=lambda item: item[0])
        page_blocks: list[dict[str, Any]] = []

        if not matches:
            content = clean_content(segment)
            if content:
                page_blocks.append(
                    {
                        "label": "__raw__",
                        "level": None,
                        "content": content,
                        "page": page_index,
                        "merge_prev": False,
                        "bbox": None,
                    }
                )
        else:
            for match_index, (match_start, match_end, label, level, box_text, _kind) in enumerate(matches):
                gap = (
                    segment[:match_start]
                    if match_index == 0
                    else segment[matches[match_index - 1][1]:match_start]
                )
                merge_prev = bool(merge_pattern.search(gap))
                if match_index == 0:
                    prefix = clean_content(merge_pattern.sub("", gap))
                    if prefix:
                        page_blocks.append(
                            {
                                "label": "__raw__",
                                "level": None,
                                "content": prefix,
                                "page": page_index,
                                "merge_prev": False,
                                "bbox": None,
                            }
                        )

                content_end = (
                    matches[match_index + 1][0]
                    if match_index + 1 < len(matches)
                    else len(segment)
                )
                content = clean_content(segment[match_end:content_end])
                boxes = parse_coordinate_values(box_text) if box_text else []
                bbox = boxes[0] if boxes else None
                page_blocks.append(
                    {
                        "label": label,
                        "level": level,
                        "content": content,
                        "page": page_index,
                        "merge_prev": merge_prev,
                        "bbox": bbox,
                    }
                )

        merged_titles: list[dict[str, Any]] = []
        for block in page_blocks:
            if merged_titles:
                previous = merged_titles[-1]
                if (
                    block["label"] == "title"
                    and previous["label"] == "title"
                    and block["page"] == previous["page"]
                    and block["level"] is not None
                    and previous["level"] is not None
                    and block["level"] == previous["level"]
                ):
                    previous["content"] = "\n".join(
                        item for item in (previous["content"], block["content"]) if item
                    )
                    continue
            merged_titles.append(block)

        document_blocks.extend(merged_titles)
        page_items: list[str] = []
        for block in merged_titles:
            base = "__raw__" if block["label"] == "__raw__" else base_type(block["label"])
            content = block["content"]
            if not content or content.lower() in noise_content:
                continue
            if base in image_labels:
                page_items.append(f"[Image] {content}" if content else "[Image]")
                continue
            if base == "title":
                level = max(1, int(block["level"] or 1))
                page_items.append(f"{'#' * level} {content}")
                continue
            if base in {"equation", "formula"}:
                page_items.append(
                    content
                    if content.startswith("$$") and content.endswith("$$")
                    else f"$$\n{content}\n$$"
                )
                continue
            if base == "algorithm":
                page_items.append(f"```\n{content}\n```")
                continue
            if base in {"table", "append_table", "cross_table"}:
                page_items.append(fix_span_attributes(content))
                continue
            if base in {"header", "footer", "page_number"}:
                page_items.append(content)
                continue
            page_items.append(content)
        page_texts.append("\n\n".join(page_items))

    merged_document_blocks: list[dict[str, Any]] = []
    for block in document_blocks:
        if merged_document_blocks:
            previous = merged_document_blocks[-1]
            if (
                block["label"] == "title"
                and previous["label"] == "title"
                and block["page"] == previous["page"]
                and block["level"] is not None
                and previous["level"] is not None
                and block["level"] == previous["level"]
            ):
                previous["content"] = "\n".join(
                    item for item in (previous["content"], block["content"]) if item
                )
                continue
        merged_document_blocks.append(block)

    parent = list(range(len(merged_document_blocks)))

    def find(index: int) -> int:
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    def union(left: int, right: int) -> None:
        left_root = find(left)
        right_root = find(right)
        if left_root != right_root:
            parent[max(left_root, right_root)] = min(left_root, right_root)

    open_chain: dict[str, int] = {}
    for index, block in enumerate(merged_document_blocks):
        label = block["label"]
        base = base_type(label)
        if label == "__raw__" or base not in chain_types:
            continue
        if label.startswith("append_"):
            tail = open_chain.get(base)
            if tail is not None:
                union(tail, index)
                open_chain[base] = index
        elif label.startswith("cross_"):
            open_chain[base] = index
        elif base == "table":
            open_chain[base] = index

    for index, block in enumerate(merged_document_blocks):
        if not block["merge_prev"] or index == 0:
            continue
        previous = merged_document_blocks[index - 1]
        if previous["page"] != block["page"]:
            continue
        if (
            block["label"] == "title"
            or base_type(block["label"]) == "text"
        ) and (
            previous["label"] == "title"
            or base_type(previous["label"]) == "text"
        ):
            union(index - 1, index)

    groups: dict[int, list[int]] = {}
    for index in range(len(merged_document_blocks)):
        root = find(index)
        groups.setdefault(root, []).append(index)

    document_items: list[str] = []
    for members in groups.values():
        head = merged_document_blocks[members[0]]
        base = "__raw__" if head["label"] == "__raw__" else base_type(head["label"])
        contents = [
            merged_document_blocks[index]["content"]
            for index in members
            if merged_document_blocks[index]["content"]
            and merged_document_blocks[index]["content"].lower() not in noise_content
        ]
        if not contents:
            continue
        if base in image_labels:
            document_items.append("\n".join(f"[Image] {content}" if content else "[Image]" for content in contents))
            continue
        if base == "title":
            level = max(1, int(head["level"] or 1))
            document_items.append(f"{'#' * level} {''.join(contents)}")
            continue
        if base in {"equation", "formula"}:
            formula = "\n".join(contents).strip()
            document_items.append(
                formula
                if formula.startswith("$$") and formula.endswith("$$")
                else f"$$\n{formula}\n$$"
            )
            continue
        if base == "algorithm":
            document_items.append("```\n" + "\n".join(contents).strip() + "\n```")
            continue
        if base in {"table", "append_table", "cross_table"}:
            table_text = merge_table_fragments(contents) if len(contents) > 1 else contents[0]
            document_items.append(fix_span_attributes(table_text))
            continue
        document_items.append("\n".join(contents))

    clean_text = "\n\n".join(item for item in document_items if item)
    clean_text = clean_text.replace("\\coloneqq", ":=").replace("\\eqqcolon", "=:")
    clean_text = stray_pattern.sub("", clean_text)
    clean_text = re.sub(r"[ \t]+\n", "\n", clean_text)
    clean_text = re.sub(r"\n{3,}", "\n\n", clean_text).strip()
    if not clean_text:
        clean_text = clean_content(text)
    if not page_texts:
        page_texts = [clean_text]

    blocks: list[dict[str, Any]] = []
    block_counter = 0
    for block in merged_document_blocks:
        if block["bbox"] is None:
            continue
        block_counter += 1
        normalized = normalize_coordinate_box(block["bbox"])
        blocks.append(
            {
                "id": f"{block['page']}-{block_counter}",
                "page": block["page"],
                "label": block["label"],
                "level": block["level"],
                "mergePrev": block["merge_prev"],
                "text": block["content"],
                **normalized,
            }
        )

    clean_pages = [
        {"page": page_index, "text": page_text}
        for page_index, page_text in enumerate(page_texts, start=1)
    ]
    return {
        "text": clean_text,
        "blocks": blocks,
        "pages": clean_pages,
    }


def get_mlx_vlm():
    try:
        import mlx_vlm
        from mlx_vlm import generate, load
    except Exception as error:
        raise ProtocolError(
            "mlx-vlm import failed in the bundled OCR executable: "
            f"{error.__class__.__name__}: {error}"
        ) from error
    return mlx_vlm, load, generate


def load_local_model(model_path: str) -> dict[str, Any]:
    path = resolve_local_path(model_path)
    cache_key = str(path)

    if cache_key not in MODEL_CACHE:
        mlx_vlm, load, _generate = get_mlx_vlm()
        try:
            with redirect_stdout(sys.stderr):
                model, processor = load(cache_key, lazy=False)
        except Exception as error:
            raise ProtocolError(
                f"Could not load local model from {cache_key}: "
                f"{error.__class__.__name__}: {error}"
            ) from error
        MODEL_CACHE[cache_key] = (model, processor)

    return {
        "model_path": cache_key,
        "mlx_vlm_version": getattr(get_mlx_vlm()[0], "__version__", "unknown"),
        "loaded_models": len(MODEL_CACHE),
    }


def get_int(value: Any, *, name: str, minimum: int, maximum: int) -> int:
    if isinstance(value, bool):
        raise ProtocolError(f"{name} must be an integer.")
    try:
        parsed = int(value)
    except (TypeError, ValueError) as error:
        raise ProtocolError(f"{name} must be an integer.") from error
    if parsed < minimum or parsed > maximum:
        raise ProtocolError(f"{name} must be between {minimum} and {maximum}.")
    return parsed


def get_float(value: Any, *, name: str, minimum: float, maximum: float) -> float:
    if isinstance(value, bool):
        raise ProtocolError(f"{name} must be a number.")
    try:
        parsed = float(value)
    except (TypeError, ValueError) as error:
        raise ProtocolError(f"{name} must be a number.") from error
    if parsed < minimum or parsed > maximum:
        raise ProtocolError(f"{name} must be between {minimum} and {maximum}.")
    return parsed


def serialize_result(result: Any) -> dict[str, Any]:
    if isinstance(result, dict):
        source = result
    else:
        source = {}
        annotations = getattr(result.__class__, "__annotations__", {})
        for name in annotations:
            value = getattr(result, name, None)
            if value is not None:
                source[name] = value
        if not source:
            text = getattr(result, "text", None)
            if text is not None:
                source["text"] = text

    text = source.get("text")
    if text is None:
        text = str(result)

    allowed_fields = (
        "text",
        "finish_reason",
        "prompt_tokens",
        "generation_tokens",
        "total_tokens",
        "prompt_tps",
        "generation_tps",
        "peak_memory",
        "cached_tokens",
        "token_ids",
    )
    serialized = {"text": text}
    for field in allowed_fields:
        if field in source:
            value = source[field]
            if isinstance(value, (str, int, float, bool)) or value is None:
                serialized[field] = value
            elif isinstance(value, (list, tuple)):
                serialized[field] = list(value)
    return serialized


def run_local_ocr(payload: dict[str, Any]) -> dict[str, Any]:
    model_path = payload.get("model_path", payload.get("model"))
    if not isinstance(model_path, str):
        raise ProtocolError("model_path must be a local model directory.")

    prompt_value = payload.get("prompt", DEFAULT_PROMPT)
    if not isinstance(prompt_value, str) or not prompt_value.strip():
        raise ProtocolError("prompt must be a non-empty string.")
    prompt = prompt_value.strip()

    max_tokens = get_int(
        payload.get("max_tokens", payload.get("maxTokens", 8192)),
        name="max_tokens",
        minimum=1,
        maximum=32768,
    )
    temperature = get_float(
        payload.get("temperature", 0.0),
        name="temperature",
        minimum=0.0,
        maximum=2.0,
    )

    images = payload.get("images")
    if images is None:
        image_value = payload.get("image")
        if image_value is None:
            images = None
        elif isinstance(image_value, str):
            images = [image_value]
        elif isinstance(image_value, list):
            images = image_value
        else:
            raise ProtocolError("image must be a local file path or a list of paths.")
    elif isinstance(images, str):
        images = [images]
    elif not isinstance(images, list):
        raise ProtocolError("images must be a local file path or a list of paths.")

    if not isinstance(images, list) or not images:
        raise ProtocolError("At least one local image or PDF path is required.")
    if not all(isinstance(image, str) for image in images):
        raise ProtocolError("Each document path must be a string.")

    preview_cache_dir = tempfile.mkdtemp(prefix="ocr1-previews-")
    with tempfile.TemporaryDirectory(prefix="ocr1-ocr-") as temporary_directory:
        document_paths, preview_pages = build_preview_pages(images, preview_cache_dir)
        image_argument: str | list[str] = (
            document_paths[0] if len(document_paths) == 1 else document_paths
        )

        model_info = load_local_model(model_path)
        cached = MODEL_CACHE[str(resolve_local_path(model_path))]
        model, processor = cached

        _mlx_vlm, _load, generate = get_mlx_vlm()
        try:
            with redirect_stdout(sys.stderr):
                result = generate(
                    model,
                    processor,
                    prompt,
                    image=image_argument,
                    max_tokens=max_tokens,
                    temperature=temperature,
                    verbose=False,
                )
        except Exception as error:
            raise ProtocolError(
                f"OCR generation failed: {error.__class__.__name__}: {error}"
            ) from error

    serialized = serialize_result(result)
    structure = parse_ocr_structure(serialized["text"])
    return {
        "model_path": model_info["model_path"],
        "text": structure["text"],
        "result": {
            **serialized,
            "text": structure["text"],
            "raw_text": serialized["text"],
            "blocks": structure["blocks"],
            "pages": structure["pages"],
            "previews": preview_pages,
            "preview_cache_dir": preview_cache_dir,
        },
    }


def unload_local_model(payload: dict[str, Any]) -> dict[str, Any]:
    model_path = payload.get("model_path", payload.get("model"))
    if model_path is not None:
        if not isinstance(model_path, str):
            raise ProtocolError("model_path must be a local model directory.")
        path = str(resolve_local_path(model_path))
        MODEL_CACHE.pop(path, None)
    else:
        MODEL_CACHE.clear()
    gc.collect()
    return {"loaded_models": len(MODEL_CACHE)}


def handle_request(request: dict[str, Any]) -> dict[str, Any]:
    action = request.get("action")
    if not isinstance(action, str) or not action.strip():
        raise ProtocolError("action must be a non-empty string.")
    action = action.strip().lower()

    if action == "ping":
        return {"protocol": PROTOCOL_VERSION}
    if action == "status":
        return {
            "protocol": PROTOCOL_VERSION,
            "loaded_models": len(MODEL_CACHE),
            "model_paths": list(MODEL_CACHE),
        }
    if action == "load":
        model_path = request.get("model_path", request.get("model"))
        if not isinstance(model_path, str):
            raise ProtocolError("model_path must be a local model directory.")
        return load_local_model(model_path)
    if action in ("generate", "ocr"):
        return run_local_ocr(request)
    if action == "unload":
        return unload_local_model(request)
    raise ProtocolError(f"Unknown action: {action}")


def run_server(initial_model_path: str | None = None) -> int:
    if initial_model_path:
        try:
            emit(
                {
                    "event": "model-loading",
                    "model_path": str(resolve_local_path(initial_model_path)),
                }
            )
            loaded = load_local_model(initial_model_path)
            emit({"event": "model-loaded", "result": loaded})
        except ProtocolError as error:
            emit({"event": "model-load-error", "ok": False, "error": str(error)})
            return 1

    mlx_vlm_version = "unknown"
    try:
        mlx_vlm, _load, _generate = get_mlx_vlm()
        mlx_vlm_version = getattr(mlx_vlm, "__version__", "unknown")
    except ProtocolError:
        pass

    emit(
        {
            "event": "ready",
            "protocol": PROTOCOL_VERSION,
            "mlx_vlm_version": mlx_vlm_version,
            "loaded_models": len(MODEL_CACHE),
        }
    )

    try:
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            request_id: Any = None
            try:
                request = json.loads(line)
                if not isinstance(request, dict):
                    raise ProtocolError("Request must be a JSON object.")
                request_id = request.get("id")
                action = str(request.get("action", "")).strip().lower()
                result = handle_request(request)
                response: dict[str, Any] = {
                    "id": request_id,
                    "ok": True,
                    "action": action,
                    "result": result,
                }
            except json.JSONDecodeError as error:
                response = {
                    "id": request_id,
                    "ok": False,
                    "error": f"Invalid JSON: {error.msg}",
                }
            except ProtocolError as error:
                response = {
                    "id": request_id,
                    "ok": False,
                    "error": str(error),
                }
            except Exception as error:
                response = {
                    "id": request_id,
                    "ok": False,
                    "error": f"{error.__class__.__name__}: {error}",
                }
            emit(response)
    except KeyboardInterrupt:
        return 0
    except BrokenPipeError:
        return 0
    return 0


def run_once(args: argparse.Namespace) -> int:
    if args.image:
        request = {
            "action": "ocr",
            "model_path": args.model_path,
            "images": args.image,
            "prompt": args.prompt,
            "max_tokens": args.max_tokens,
            "temperature": args.temperature,
        }
        try:
            result = run_local_ocr(request)
        except ProtocolError as error:
            emit({"ok": False, "error": str(error)})
            return 1
        except Exception as error:
            emit(
                {
                    "ok": False,
                    "error": f"{error.__class__.__name__}: {error}",
                }
            )
            return 1
        emit({"ok": True, "action": "ocr", "result": result})
        return 0

    try:
        result = load_local_model(args.model_path)
    except ProtocolError as error:
        emit({"ok": False, "error": str(error)})
        return 1
    except Exception as error:
        emit({"ok": False, "error": f"{error.__class__.__name__}: {error}"})
        return 1
    emit({"ok": True, "action": "load", "result": result})
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Local-only MLX-VLM OCR entry for ocr1."
    )
    parser.add_argument(
        "--model",
        "--model-path",
        dest="model_path",
        help="Local directory containing an MLX model.",
    )
    parser.add_argument(
        "--image",
        action="append",
        help="Local image path. Repeat to pass multiple images.",
    )
    parser.add_argument(
        "--prompt",
        default=DEFAULT_PROMPT,
        help="OCR or generation prompt.",
    )
    parser.add_argument("--max-tokens", type=int, default=8192)
    parser.add_argument("--temperature", type=float, default=0.0)
    parser.add_argument(
        "--once",
        action="store_true",
        help="Run one load or OCR operation instead of the JSONL server.",
    )
    parser.add_argument(
        "--load-only",
        action="store_true",
        help="Load the model once and exit.",
    )
    return parser


def main() -> int:
    parser = build_parser()
    args = parser.parse_args()

    if args.image or args.once or args.load_only:
        if not args.model_path:
            parser.error("--model/--model-path is required for one-shot mode.")
        return run_once(args)

    return run_server(args.model_path)


if __name__ == "__main__":
    raise SystemExit(main())
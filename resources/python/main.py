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
    try:
        parsed = ast.literal_eval(value.strip())
    except (SyntaxError, ValueError):
        return []

    if not isinstance(parsed, (list, tuple)):
        return []
    if len(parsed) == 4 and all(isinstance(item, (int, float)) for item in parsed):
        parsed = [parsed]

    boxes: list[list[float]] = []
    for box in parsed:
        if (
            isinstance(box, (list, tuple))
            and len(box) == 4
            and all(isinstance(item, (int, float)) for item in box)
        ):
            boxes.append([float(item) for item in box])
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

    raw_pages = re.split(r"<PAGE>", raw_text)
    if raw_text.startswith("<PAGE>"):
        raw_pages = raw_pages[1:]
    if not raw_pages:
        raw_pages = [raw_text]

    blocks: list[dict[str, Any]] = []
    clean_pages: list[str] = []

    modern_pattern = re.compile(
        r"<BLOCK>\s*([A-Za-z_][\w-]*)\s*\[([^\]]+)\]<FORK>",
        re.DOTALL,
    )
    legacy_marker_pattern = re.compile(
        r"<\|ref\|>(.*?)<\|/ref\|><\|det\|>\s*(.*?)\s*<\|/det\|>",
        re.DOTALL,
    )
    legacy_det_pattern = re.compile(
        r"<\|det\|>\s*([A-Za-z_][\w-]*)\s*(\[[^\]]+\])\s*<\|/det\|>",
        re.DOTALL,
    )

    for page_index, page_text in enumerate(raw_pages, start=1):
        page_text = page_text.strip()
        if not page_text:
            clean_pages.append("")
            continue

        page_clean = page_text
        page_blocks: list[dict[str, Any]] = []

        modern_matches = list(modern_pattern.finditer(page_text))
        for match_index, match in enumerate(modern_matches):
            text_start = match.end()
            text_end = (
                modern_matches[match_index + 1].start()
                if match_index + 1 < len(modern_matches)
                else len(page_text)
            )
            block_text = page_text[text_start:text_end].strip()
            block_text = re.sub(r"<BLOCK>|<PAGE>|<FORK>", "", block_text).strip()
            boxes = parse_coordinate_values(match.group(2))
            for box_index, box in enumerate(boxes):
                page_blocks.append(
                    {
                        "id": f"{page_index}-{len(blocks) + 1}-{box_index}",
                        "page": page_index,
                        "label": match.group(1).strip(),
                        "text": block_text,
                        **normalize_coordinate_box(box),
                    }
                )

        legacy_matches = list(legacy_marker_pattern.finditer(page_text))
        for match_index, match in enumerate(legacy_matches):
            text_start = match.end()
            text_end = (
                legacy_matches[match_index + 1].start()
                if match_index + 1 < len(legacy_matches)
                else len(page_text)
            )
            block_text = page_text[text_start:text_end].strip()
            boxes = parse_coordinate_values(match.group(2))
            for box_index, box in enumerate(boxes):
                page_blocks.append(
                    {
                        "id": f"{page_index}-{len(blocks) + 1}-{box_index}",
                        "page": page_index,
                        "label": match.group(1).strip(),
                        "text": block_text,
                        **normalize_coordinate_box(box),
                    }
                )

        legacy_det_matches = list(legacy_det_pattern.finditer(page_text))
        for match_index, match in enumerate(legacy_det_matches):
            text_start = match.end()
            text_end = (
                legacy_det_matches[match_index + 1].start()
                if match_index + 1 < len(legacy_det_matches)
                else len(page_text)
            )
            block_text = page_text[text_start:text_end].strip()
            boxes = parse_coordinate_values(match.group(2))
            for box_index, box in enumerate(boxes):
                page_blocks.append(
                    {
                        "id": f"{page_index}-{len(blocks) + 1}-{box_index}",
                        "page": page_index,
                        "label": match.group(1).strip(),
                        "text": block_text,
                        **normalize_coordinate_box(box),
                    }
                )

        page_clean = modern_pattern.sub("", page_clean)
        page_clean = re.sub(r"<FORK>", "", page_clean)
        page_clean = legacy_marker_pattern.sub("", page_clean)
        page_clean = legacy_det_pattern.sub("", page_clean)
        page_clean = re.sub(r"<PAGE>|<BLOCK>", "", page_clean)
        page_clean = re.sub(r"\n{3,}", "\n\n", page_clean).strip()
        clean_pages.append(page_clean)
        blocks.extend(page_blocks)

    clean_text = "\n\n".join(
        page_text for page_text in clean_pages if page_text
    )
    if not clean_text:
        clean_text = raw_text.strip()

    return {
        "text": clean_text,
        "blocks": blocks,
        "pages": [
            {"page": page_index, "text": page_text}
            for page_index, page_text in enumerate(clean_pages, start=1)
        ],
    }


def get_mlx_vlm():
    try:
        import mlx_vlm
        from mlx_vlm import generate, load
    except ImportError as error:
        raise ProtocolError(
            "mlx-vlm is not installed in the standalone Python environment."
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
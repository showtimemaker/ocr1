#!/usr/bin/env python3

import argparse
import gc
import json
import os
import sys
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

    image_argument: str | list[str] | None
    if images is None:
        image_argument = None
    elif isinstance(images, list):
        if not images:
            image_argument = None
        else:
            if not all(isinstance(image, str) for image in images):
                raise ProtocolError("Each image path must be a string.")
            image_argument = (
                resolve_image_path(images[0])
                if len(images) == 1
                else [resolve_image_path(image) for image in images]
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
    return {
        "model_path": model_info["model_path"],
        "text": serialized["text"],
        "result": serialized,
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
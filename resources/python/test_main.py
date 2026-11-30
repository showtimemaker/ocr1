import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import main


class LocalModelProtocolTests(unittest.TestCase):
    def setUp(self):
        main.MODEL_CACHE.clear()

    def tearDown(self):
        main.MODEL_CACHE.clear()

    def test_offline_environment_is_enabled_before_model_loading(self):
        self.assertEqual(os.environ.get("HF_HUB_OFFLINE"), "1")
        self.assertEqual(os.environ.get("TRANSFORMERS_OFFLINE"), "1")

    def test_resolve_local_path_rejects_missing_model_directory(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            missing = Path(temporary_directory) / "missing-model"
            with self.assertRaises(main.ProtocolError):
                main.resolve_local_path(str(missing))

    def test_load_action_uses_the_resolved_local_directory(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            model_path = Path(temporary_directory) / "local-model"
            model_path.mkdir()

            fake_model = object()
            fake_processor = object()

            def fake_load(path, lazy=False):
                self.assertEqual(path, str(model_path.resolve()))
                self.assertFalse(lazy)
                return fake_model, fake_processor

            mlx_vlm = SimpleNamespace(__version__="test")
            fake_generate = lambda *args, **kwargs: None

            with patch.object(
                main,
                "get_mlx_vlm",
                return_value=(mlx_vlm, fake_load, fake_generate),
            ):
                result = main.handle_request(
                    {"action": "load", "model_path": str(model_path)}
                )

            self.assertEqual(result["model_path"], str(model_path.resolve()))
            self.assertEqual(result["loaded_models"], 1)
            self.assertIn(str(model_path.resolve()), main.MODEL_CACHE)

    def test_ocr_action_passes_a_local_image_to_generate(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            model_path = Path(temporary_directory) / "local-model"
            model_path.mkdir()
            image_path = Path(temporary_directory) / "local.png"
            image_path.write_bytes(b"local-image")

            fake_model = object()
            fake_processor = object()
            received = {}

            def fake_load(path, lazy=False):
                return fake_model, fake_processor

            def fake_generate(model, processor, prompt, **kwargs):
                received.update(
                    {
                        "model": model,
                        "processor": processor,
                        "prompt": prompt,
                        **kwargs,
                    }
                )
                return SimpleNamespace(
                    text="detected text",
                    generation_tokens=3,
                    finish_reason="stop",
                )

            mlx_vlm = SimpleNamespace(__version__="test")
            with patch.object(
                main,
                "get_mlx_vlm",
                return_value=(mlx_vlm, fake_load, fake_generate),
            ):
                result = main.handle_request(
                    {
                        "action": "ocr",
                        "model_path": str(model_path),
                        "image": str(image_path),
                        "prompt": "Extract text",
                        "max_tokens": 64,
                        "temperature": 0,
                    }
                )

            self.assertIs(received["model"], fake_model)
            self.assertIs(received["processor"], fake_processor)
            self.assertEqual(received["prompt"], "Extract text")
            self.assertEqual(received["image"], str(image_path.resolve()))
            self.assertEqual(received["max_tokens"], 64)
            self.assertEqual(received["temperature"], 0.0)
            self.assertEqual(result["text"], "detected text")


if __name__ == "__main__":
    unittest.main()

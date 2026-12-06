import os
import sys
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

    def test_default_prompt_matches_the_official_model_example(self):
        self.assertEqual(main.DEFAULT_PROMPT, "Multi page parsing.")

    def test_parse_ocr_structure_extracts_modern_blocks_and_normalizes_coordinates(self):
        raw_text = (
            "<PAGE><BLOCK>title[0, 0, 499.5, 100]<FORK>Quarterly Report"
            "<BLOCK>text[100, 200, 900, 300]<FORK>Revenue increased."
        )

        structure = main.parse_ocr_structure(raw_text)

        self.assertEqual(len(structure["blocks"]), 2)
        self.assertEqual(structure["blocks"][0]["label"], "title")
        self.assertEqual(structure["blocks"][0]["text"], "Quarterly Report")
        self.assertAlmostEqual(structure["blocks"][0]["x"], 0.0)
        self.assertAlmostEqual(structure["blocks"][0]["width"], 499.5 / 999.0 * 100.0)
        self.assertEqual(structure["blocks"][1]["page"], 1)

    def test_parse_ocr_structure_supports_legacy_reference_markers(self):
        raw_text = (
            "<|ref|>table<|/ref|><|det|>[[10, 20, 300, 400]]<|/det|>"
            "Product | Amount"
        )

        structure = main.parse_ocr_structure(raw_text)

        self.assertEqual(len(structure["blocks"]), 1)
        self.assertEqual(structure["blocks"][0]["label"], "table")
        self.assertEqual(structure["blocks"][0]["text"], "Product | Amount")
        self.assertGreater(structure["blocks"][0]["width"], 0)
        self.assertGreater(structure["blocks"][0]["height"], 0)

    def test_parse_ocr_structure_renders_title_levels_and_marker_variants(self):
        raw_text = (
            "<PAGE><BLOCK>title<LEVEL2>[99, 126, 723, 196]<FORK>Quarterly Report"
            "<BLOCK>text[100, 200, 900, 300]<LEVEL3><FORK>Revenue increased."
            "<BLOCK>equation[200, 400, 800, 500]<FORK>E = mc^2"
            "<BLOCK>table[50, 500, 950, 700]<FORK>"
            "<table><tr><th>Year</th><th>Value</th></tr>"
            "<tr><td>2025</td><td>100</td></tr></table>"
        )

        structure = main.parse_ocr_structure(raw_text)

        self.assertIn("## Quarterly Report", structure["text"])
        self.assertIn("Revenue increased.", structure["text"])
        self.assertIn("$$", structure["text"])
        self.assertIn("<table>", structure["text"])
        title = next(block for block in structure["blocks"] if block["label"] == "title")
        self.assertEqual(title["level"], 2)
        text_block = next(block for block in structure["blocks"] if block["label"] == "text")
        self.assertEqual(text_block["level"], 3)

    def test_parse_ocr_structure_supports_cross_page_tables_and_merge_markers(self):
        raw_text = (
            "<PAGE><BLOCK>cross_table[10, 20, 990, 400]<FORK>"
            "<table><tr><th>Item</th><th>Total</th></tr>"
            "<tr><td>A</td><td>10</td></tr></table>"
            "<PAGE><BLOCK>append_table[10, 20, 990, 400]<FORK>"
            "<table><tr><th>Item</th><th>Total</th></tr>"
            "<tr><td>B</td><td>20</td></tr></table>"
        )

        structure = main.parse_ocr_structure(raw_text)

        self.assertIn("<table>", structure["text"])
        self.assertIn("<td>A</td>", structure["text"])
        self.assertIn("<td>B</td>", structure["text"])
        self.assertNotIn("<BLOCK>", structure["text"])
        self.assertNotIn("<LEVEL", structure["text"])
        self.assertNotIn("<PAGE>", structure["text"])

    def test_parse_ocr_structure_supports_more_layout_labels(self):
        raw_text = (
            "<PAGE>"
            "<BLOCK>header[10, 10, 990, 50]<FORK>Document Header"
            "<BLOCK>image[100, 100, 500, 300]<FORK>Chart caption"
            "<BLOCK>formula[100, 350, 900, 450]<FORK>x = y + z"
            "<BLOCK>algorithm[100, 500, 900, 700]<FORK>print('hello')"
            "<BLOCK>aside_text[100, 720, 900, 800]<FORK>Margin note"
            "<BLOCK>page_number[800, 950, 990, 990]<FORK>3"
        )

        structure = main.parse_ocr_structure(raw_text)

        self.assertIn("Document Header", structure["text"])
        self.assertIn("[Image] Chart caption", structure["text"])
        self.assertIn("$$", structure["text"])
        self.assertIn("```", structure["text"])
        self.assertIn("Margin note", structure["text"])
        self.assertIn("3", structure["text"])
        labels = {block["label"] for block in structure["blocks"]}
        self.assertTrue(
            {"header", "image", "formula", "algorithm", "aside_text", "page_number"}
            .issubset(labels)
        )

    def test_parse_ocr_structure_splits_pages(self):
        raw_text = "<PAGE>First page<BLOCK>text[10, 20, 30, 40]<FORK>Hello<PAGE>Second page"

        structure = main.parse_ocr_structure(raw_text)

        self.assertEqual(len(structure["pages"]), 2)
        self.assertEqual(structure["pages"][0]["page"], 1)
        self.assertEqual(structure["pages"][1]["page"], 2)
        self.assertEqual(structure["blocks"][0]["page"], 1)

    def test_ocr_action_uses_the_default_prompt_when_prompt_is_omitted(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            model_path = Path(temporary_directory) / "local-model"
            model_path.mkdir()
            image_path = Path(temporary_directory) / "local.png"
            image_path.write_bytes(b"local-image")

            fake_model = object()
            fake_processor = object()
            received_prompt = {}

            def fake_load(path, lazy=False):
                return fake_model, fake_processor

            def fake_generate(model, processor, prompt, **kwargs):
                received_prompt["prompt"] = prompt
                return SimpleNamespace(text="detected text")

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
                    }
                )

            self.assertEqual(received_prompt["prompt"], main.DEFAULT_PROMPT)
            self.assertEqual(result["text"], "detected text")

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

    def test_pdf_pages_are_rendered_to_local_png_files(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            pdf_path = Path(temporary_directory) / "document.pdf"
            pdf_path.write_bytes(b"%PDF-local-test")
            output_dir = Path(temporary_directory) / "rendered"

            class FakePixmap:
                def save(self, path):
                    Path(path).write_bytes(b"png")

            class FakePage:
                def get_pixmap(self, matrix, alpha):
                    return FakePixmap()

            class FakeDocument:
                needs_pass = False
                page_count = 2

                def load_page(self, index):
                    return FakePage()

                def close(self):
                    return None

            fitz_module = SimpleNamespace(
                open=lambda path: FakeDocument(),
                Matrix=lambda x, y: (x, y),
            )

            with patch.dict(sys.modules, {"fitz": fitz_module}):
                rendered = main.render_pdf_pages(str(pdf_path), str(output_dir))

            self.assertEqual(len(rendered), 2)
            self.assertTrue(all(Path(path).is_file() for path in rendered))
            self.assertTrue(all(Path(path).suffix == ".png" for path in rendered))

    def test_document_inputs_keep_images_and_expand_pdfs(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            image_path = Path(temporary_directory) / "page.png"
            image_path.write_bytes(b"local-image")
            pdf_path = Path(temporary_directory) / "document.pdf"
            pdf_path.write_bytes(b"%PDF-local-test")
            rendered_page = str(Path(temporary_directory) / "rendered-page.png")
            output_dir = str(Path(temporary_directory) / "rendered")

            with patch.object(
                main,
                "render_pdf_pages",
                return_value=[rendered_page],
            ) as render_pages:
                rendered = main.expand_document_inputs(
                    [str(image_path), str(pdf_path)],
                    output_dir,
                )

            self.assertEqual(rendered, [str(image_path.resolve()), rendered_page])
            render_pages.assert_called_once_with(str(pdf_path.resolve()), output_dir)


if __name__ == "__main__":
    unittest.main()

<p align="center">
  <img src="resources/icon.png" alt="ocr1 logo" width="128" />
</p>

<h1 align="center">ocr1</h1>

<p align="center">
  <strong>Offline OCR for images and PDFs — powered by open-source vision-language models running entirely on your Mac.</strong>
</p>

<p align="center">
  <a href="https://github.com/ShowTimeMaker/ocr1/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/ShowTimeMaker/ocr1" /></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg" /></a>
  <img alt="Platform: macOS Apple Silicon" src="https://img.shields.io/badge/platform-macOS%20Apple%20Silicon-black.svg" />
  <img alt="Offline" src="https://img.shields.io/badge/offline-ready-brightgreen.svg" />
</p>

## Features

- **Fully offline** — models run locally on Apple Silicon via [MLX](https://github.com/ml-explore/mlx); no documents or OCR text ever leave your machine.
- **Images and PDFs** — batch process PNG, JPG, TIFF, WebP, BMP, and GIF files as well as multi-page PDFs.
- **Layout-aware output** — the Preview view renders titles, tables, formulas, code blocks, lists, and other recognized structure; the Text view shows clean readable output you can export.
- **Built-in PDF viewer** — inspect the source page alongside OCR results with a pdfjs-based previewer.
- **Nine open-source models** — choose from popular document OCR models with multiple quantizations (bf16 down to 4-bit), downloaded on demand.

## Requirements

- macOS on **Apple Silicon** (arm64)
- Sufficient RAM for your chosen quantization — smaller 4-bit models run on modest machines; full-precision (bf16) models need proportionally more memory

## Download

Grab the latest DMG from the [releases page](https://github.com/ShowTimeMaker/ocr1/releases/latest) and drag ocr1 into your Applications folder. The first OCR run downloads the model you select — no other setup is required.

## Supported models

All models run locally on Apple Silicon via MLX and are downloaded on demand from [mlx-community](https://huggingface.co/mlx-community) on Hugging Face:

| Model                                                                          | Description                                         | Quantizations                    | License    |
| ------------------------------------------------------------------------------ | --------------------------------------------------- | -------------------------------- | ---------- |
| [GLM-OCR](https://huggingface.co/mlx-community/GLM-OCR-bf16)                   | Multilingual OCR vision-language model              | bf16, 8-bit, 6-bit, 5-bit, 4-bit | MIT        |
| [olmOCR-2](https://huggingface.co/mlx-community/olmOCR-2-7B-1025-bf16)         | PDF-first OCR vision-language model                 | bf16, 8-bit, 6-bit, 4-bit        | Apache-2.0 |
| [PaddleOCR-VL-1.5](https://huggingface.co/mlx-community/PaddleOCR-VL-1.5-bf16) | Layout-aware document parsing vision-language model | bf16, 8-bit, 4-bit               | Apache-2.0 |
| [DeepSeek-OCR](https://huggingface.co/mlx-community/DeepSeek-OCR-bf16)         | Document OCR vision-language model                  | bf16, 8-bit, 6-bit, 5-bit, 4-bit | MIT        |
| [Unlimited-OCR-2](https://huggingface.co/mlx-community/Unlimited-OCR-2-bf16)   | Multilingual OCR vision-language model              | bf16, 8-bit, 6-bit, 4-bit        | MIT        |
| [DeepSeek-OCR-2](https://huggingface.co/mlx-community/DeepSeek-OCR-2-bf16)     | Multilingual OCR vision-language model              | bf16, 8-bit, 6-bit, 4-bit        | Apache-2.0 |
| [dots.ocr](https://huggingface.co/mlx-community/dots.ocr-bf16)                 | Multilingual document OCR vision-language model     | bf16, 8-bit, 6-bit, 5-bit, 4-bit | MIT        |
| [Unlimited-OCR](https://huggingface.co/mlx-community/Unlimited-OCR-bf16)       | Multilingual OCR vision-language model              | bf16, 8-bit, 6-bit, 4-bit        | MIT        |
| [typhoon-ocr1.5](https://huggingface.co/mlx-community/typhoon-ocr1.5-2b-8bit)  | Thai and English OCR vision-language model          | 8-bit                            | Apache-2.0 |

## Development

### Prerequisites

- Node.js and npm
- Python 3 (used to build the local OCR engine)
- macOS on Apple Silicon (the bundled MLX runtime requires arm64)

### Getting started

```bash
npm install
npm run dev
```

### Building from source

```bash
# Build the Python OCR engine and package the macOS app
npm run build:mac
```

The desktop build scripts run the Python preparation step automatically before Electron packaging.

### Python OCR engine

The OCR engine is a standalone [mlx-vlm](https://github.com/ml-explore/mlx-vlm)-based runtime bundled into the app:

- Run `npm run build:python` to download the [python-build-standalone](https://github.com/astral-sh/python-build-standalone) runtime into `.venv` and create `dist/ocr1-python` with [PyInstaller](https://pyinstaller.org/).
- The engine communicates with the desktop shell over a JSONL protocol and is forced to run fully offline — a local model path never falls back to a Hugging Face download.

### Other scripts

| Command             | Description                                 |
| ------------------- | ------------------------------------------- |
| `npm run dev`       | Start the app in development mode           |
| `npm run build`     | Type-check and build the desktop app        |
| `npm run lint`      | Run ESLint                                  |
| `npm run format`    | Format code with Prettier                   |
| `npm run typecheck` | Run TypeScript checks for main and renderer |
| `npm test`          | Run the Vitest test suite                   |

## License

This project is licensed under the [MIT License](LICENSE) — see the [LICENSE](LICENSE) file for details.

Copyright (c) 2026 ShowTimeMaker

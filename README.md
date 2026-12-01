# ocr1

An **offline OCR** desktop application powered by **open-source models** — document OCR for **images** and **PDFs**.

## Tech Stack

- **Electron + React + TypeScript** (via [electron-vite](https://electron-vite.org)) — desktop shell and UI
- **Python** — local OCR engine and model runtime, distributed as a standalone build via [python-build-standalone](https://github.com/astral-sh/python-build-standalone) (astral-sh)
- **[MLX-VLM](https://github.com/ml-explore/mlx-vlm)** — vision-language model inference on Apple Silicon (MLX)
- **Open-source OCR models** — document OCR for images and PDFs

## Usage

1. Choose one or more PNG, JPG, TIFF, WebP, or PDF files.
2. Select and download a local OCR model.
3. Adjust the prompt or output limit if needed.
4. Run OCR, then copy or save the recognized text.


## License

This project is licensed under the [MIT License](LICENSE) — see the [LICENSE](LICENSE) file for details.

Copyright (c) 2026 ShowTimeMaker

# ocr1

An **offline OCR** desktop application powered by **open-source models** — document OCR for **images** and **PDFs**.

## Tech Stack

- **Electron + React + TypeScript** (via [electron-vite](https://electron-vite.org)) — desktop shell and UI
- **Python** — local OCR engine and model runtime, built with [PyInstaller](https://pyinstaller.org/) and a build-time [python-build-standalone](https://github.com/astral-sh/python-build-standalone) environment
- **[MLX-VLM](https://github.com/ml-explore/mlx-vlm)** — vision-language model inference on Apple Silicon (MLX)
- **Open-source OCR models** — document OCR for images and PDFs

## Usage

1. Choose one or more PNG, JPG, TIFF, WebP, or PDF files.
2. Select and download a local OCR model.
3. Adjust the prompt or output limit if needed. The default prompt is the official model example: `Multi page parsing.`.
4. Run OCR. The Preview view shows the original page or OCR-rendered layout; the Text view renders titles, tables, formulas, code, lists, and other recognized content as a readable document.

## Logs

- Application logs are stored in the system application logs directory as `ocr1.log`.
- Open **Runtime setup → Application logs** in the app to refresh, open, or clear logs.
- Logs include runtime, model, OCR, export, and error status information without OCR result text.

## Python build

- Run `npm run build:python` to download the Standalone Python runtime into `.venv` and create `dist/ocr1-python` with PyInstaller.
- Desktop build scripts run this preparation step automatically before Electron packaging.

## License

This project is licensed under the [MIT License](LICENSE) — see the [LICENSE](LICENSE) file for details.

Copyright (c) 2026 ShowTimeMaker

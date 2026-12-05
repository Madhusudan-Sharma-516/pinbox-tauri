# PinBox (Tauri)

Modern desktop link organizer with automatic clipboard capture, social media categorization, folder card groups, and low-quality local thumbnail caching — built with [Tauri v2](https://v2.tauri.app/).

## Features

- **Clipboard Auto-Capture**: Automatically detects copied links (`YouTube`, `Instagram`, `X / Twitter`, `TikTok`, `Reddit`, `GitHub`, `LinkedIn`, `Pinterest`, `Spotify`, `Facebook`, `Twitch`, `Discord`, `Articles`, `Design`, `Shopping`, and general web links).
- **Quick-Save Floating Popup & Clickable Notifications**: Save links in the background without interrupting your workflow, with customizable popup position (`Bottom Right`, `Bottom Left`, `Bottom Center`).
- **Folder Card Groups & Drag-and-Drop**: Organize links into color-coded, icon-customized folder cards and drag links directly into folders.
- **Low-Quality Local Thumbnail Caching**: Automatically fetches OpenGraph / oEmbed / fxtwitter / Microlink previews and compresses thumbnails locally to JPEG (`240px`, `360px`, or `480px`).
- **System Tray & Custom Titlebar**: Borderless desktop UI with dark/light themes, tray minimize support, and JSON backup import/export.

## Development

```bash
npm install
npm run dev
```

## Building via GitHub Actions

Push to `main` or trigger the **Build PinBox** workflow in GitHub Actions to build installers/bundles automatically. Pushing a version tag like `v1.0.0` also creates a GitHub Release with the built artifacts.

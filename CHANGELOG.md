# Changelog

What changed in each version of Hopper, newest first. Only 2.1.0 has a release; the other versions are the numbers in `package.json`, dated the day they were set.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [2.1.0] - 2026-12-07

### Added

- Install with one command straight from GitHub: `npm install -g https://github.com/p32929/hopper/archive/refs/tags/v2.1.0.tar.gz`, then run `hopper`.
- `--port`, `--root`, `--host` and `--help` options.
- Docs: an install section in the README.

## [2.0.10] - 2026-11-30

### Added

- When an upload or paste meets a name that already exists, Hopper asks: Replace (Merge for a folder), Keep both or Skip, for one item or for all. A replaced file is only swapped once the new one has fully arrived.
- Copy, cut and paste files and folders, also with Ctrl/Cmd+C/X/V, with a bar showing what is waiting to be pasted.
- A right-click menu on items (open, download, copy, cut, duplicate, rename, copy path, delete) and on empty space (paste, new folder, upload, select all, refresh), and a ⋯ button for phones.
- Video thumbnails, made in the browser from a frame of the video.
- Docs: dark mode screenshots, and why having no dependencies matters.

### Changed

- Docs: README rewritten in plain English, with a new share and support footer and a "You might also like" row of other apps.

### Fixed

- Folder upload and download with very large files and many files: ZIPs over 4 GB or with more than 65,535 files work, already-compressed files are stored as they are, and problems show as a message instead of replacing the page.
- Uploads with very long names and empty folders; files go up 3 at a time, with a short progress panel and Retry failed.
- ZIP downloads follow links to folders, but never into a loop.
- Grid thumbnails no longer spill out of their tile on phones.

## [2.0.0] - 2026-11-14

### Added

- A redesigned file manager: list and grid views, dark mode and a phone layout.
- Preview images, video, audio, PDFs and code without downloading.
- Rename, delete and new folder.
- Download folders as a ZIP.
- Uploads that resume after a break.
- An optional password, with a block after 5 wrong tries.
- Docs: a Sponsor button and support details in the README.

## [1.0.0] - 2025-03-22

First version, a small web server for uploading files to your computer from any device on the network. Changes made while it was still 1.0.0, up to 2025-05-23:

### Added

- Upload files in the background, with upload details and a cancel button.
- Download files as well as upload them.
- Upload whole folders.
- A help dialog and a link to the source code.

### Changed

- Faster uploads and an updated design.

### Fixed

- Upload errors, and errors no longer shown when a file's details can't be read.

[2.1.0]: https://github.com/p32929/hopper/releases/tag/v2.1.0

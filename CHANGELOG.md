# Changelog

What changed in each version of Hopper, newest first. Only 2.1.0 has a release; the other versions are the numbers in `package.json`, dated the day they were set.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added

- When your sign-in ends while the page is open, Hopper asks for the password on top of the page. Uploads and what you were typing are kept.
- "Try again" when a folder cannot load because the connection is gone.
- Downloads send `ETag` and `Last-Modified`, so a browser can safely carry on a broken download. `HEAD` requests work.
- A "Good to know" section in the README.

### Changed

- Only items you can see are deleted, moved, copied or downloaded: ticked files that the filter hides do not count.
- A finished upload, rename, delete or paste keeps your filter, ticked files and scroll position.
- An upload waits up to 5 minutes for a lost connection, and Retry goes on where it stopped.
- `FM_TRUST_PROXY` is on only for `1` or `true` (`0` used to turn it on), and uses the last address in `X-Forwarded-For`.
- A wrong setting stops the start with one clear line. A mistyped or empty `--password` or `--root` used to start without protection.
- Partial files are now called `.hopper-<id>.part`, and old ones are removed also after a restart.
- The sign-in cookie has the port in its name, so two Hoppers on one address no longer sign each other out. You need to sign in once more after updating.
- Big folders open much faster, and ticking a file in them is immediate. Big files that do not get smaller are no longer compressed in a ZIP, and the others are compressed on several processor cores at once.
- On tablets the grid shows only the ⋯ button, so the picture stays visible. Long paths on small screens start with a "…" button.
- Back closes an open preview. Back, and any other change of folder, also closes the ⋯ and right-click menus, the drawer and the + sheet.
- Paste, New folder and Upload wait when you have just opened a folder that is slow to appear, and then work in that folder. If it cannot be opened, nothing happens and Hopper says so.

### Fixed

- **Lost files:** the page said "Uploaded" when the last step had failed (very long names, empty files on a bad connection).
- **Lost files:** files with the same name that arrived at the same moment could overwrite each other.
- **Lost files:** Replace by copy or move removed the old file even when the new one did not fit on the disk.
- **Lost files:** merging a folder with itself through a link deleted it.
- **Lost files:** a menu that stayed open after Back worked on the folder you had gone to, so its Delete could remove a file with the same name there. A menu now always means the folder it was opened on.
- **Crash:** a download or ZIP that the visitor broke off could leave its file open. On Node 26 that stopped the server.
- **Security:** guesses sent at the same time, or a made-up `X-Forwarded-For`, got past the 5-try limit.
- **Security:** links inside the `--root` folder could be used to write outside it, and ZIPs included files from outside.
- **Security:** Home, the `--root` folder and the folders above them could be deleted, moved or renamed in some ways.
- **Security:** without a password, another website could add files.
- One unreadable file broke the whole ZIP. It is now left out and named. The same for files dated after 2107.
- Upright photos fit the preview. Empty text files open. UTF-16 text is readable, and binary data in a `.txt` is no longer shown as text.
- Enter on a file opened the one before it.
- The tick in the phone grid was white on white.
- When the sign-in had ended, a file you opened said it could not be shown, even after the password. It now opens by itself, and a PDF asks for the password too.
- In Firefox the copy and cut keys did nothing after a Shift-click.
- Unreadable and vanished files say so, instead of "Cannot reach the server" or nothing.
- New folder on the "Can't open this folder" screen made the folder somewhere else. The path shown there is now the wrong one you asked for, and Back leaves the screen.
- A slow folder no longer replaces the one you opened after it, and folders open at the top.
- An upload whose last answer got lost made a second copy.
- Uploading into a deleted folder silently made it again.
- Replace keeps the permissions of the old file.
- Names keep their spaces and, on Linux and macOS, backslashes. Names longer than Linux allows get a clear message, and what you typed stays.
- Files of your own that end in `.part` are listed and zipped.
- Links that point outside the `--root` folder can be renamed and deleted, and deleting a link says that only the link goes.
- `--root /` works. `m2` can be renamed to `M2` on a Mac.
- Pasting several items goes on when one fails, and names it.
- Keys work after ticking "Select all" with the mouse, with the Mac delete key, and after a click in a PDF once the mouse leaves it. Escape closes the menu and the + sheet.
- Bad requests get a clear answer instead of "Server error", and cancelled uploads no longer fill the log.
- Smaller texts: no more "null" on empty screens, "Upload cancelled", the new name after Keep both, no extra line number at the end of a file, and a message for wrong addresses and links to deleted folders.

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

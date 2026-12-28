# Hopper

A clean, self-hosted web file manager with **zero dependencies**. Install it with one command (or clone it), run it with Node.js, and you can browse, upload, download and organise files on that machine from any browser, on your computer or your phone.

**No third-party packages, so there is no supply chain to attack.** Other self-hosted file managers pull in dozens or hundreds of npm packages, and one hijacked package is enough to read every file on your server. Hopper uses only Node.js itself: nothing to `npm install` to run it, no `node_modules`, no CDN scripts. All the code that touches your files is in this repo.

![Hopper file list in dark mode](docs/screenshots/desktop.png)

<p align="center">
  <img src="docs/screenshots/photos-grid.png" width="49%" alt="Photos in grid view with thumbnails">
  <img src="docs/screenshots/code-viewer.png" width="49%" alt="Code file opened in the viewer with colours and line numbers">
</p>

<p align="center">
  <img src="docs/screenshots/phone.png" height="420" alt="Hopper on a phone">
  <img src="docs/screenshots/phone-grid.png" height="420" alt="Grid view on a phone">
  <img src="docs/screenshots/tablet.png" height="420" alt="Hopper on a tablet">
</p>

## Features

1. **A fast, tidy interface:** list or grid view with **thumbnails for photos and videos** (video frames are made by your browser, so the server needs nothing extra), sorting, a filter box, breadcrumbs you can type into, and light and dark themes.
2. **Upload** files or whole folders with a button or by drag and drop. Big files go up in pieces and **pick up where they stopped** after a network hiccup. You see progress, speed and time left, and you can cancel. If Hopper restarts meanwhile, you sign in again on the same page and the upload goes on.
3. **Download** one file, or pick several files and folders (or a whole folder) and get them as **one ZIP**. The ZIP is made by Hopper itself, works for files over 4 GB and folders with more than 65,535 files, and skips re-compressing videos and photos, so it is quick. Files the server cannot read are left out, and Hopper names them.
4. **Copy, cut and paste, duplicate, rename, create folders and delete** (deleting asks first). Right-click a file or folder, or tap its **⋯** button on a phone, for a menu with every action; right-click empty space for paste, new folder and upload.
5. **Preview in the browser** instead of downloading: images, video, audio, PDF, and any text or code file (`.js`, `.py`, `.json`, `Dockerfile`, logs and more) with colours, line numbers, and the arrow keys to move to the next or previous file.
6. **Keyboard shortcuts:** `/` filter, `Ctrl/Cmd+A` select all, `Ctrl/Cmd+C` / `X` / `V` copy, cut and paste, `F2` rename, `Delete` (or the Mac's delete key) delete, `Alt+↑` parent folder, `Ctrl/Cmd+L` type a path.
7. Works well on **phones and tablets**.
8. **Asks before overwriting:** when an upload or a paste meets a name that is already there, you choose **Replace** (for a folder: **Merge**), **Keep both** (`photo (1).jpg`) or **Skip**, for each item or all at once. A replaced file is only swapped out once the new one has fully arrived.

## Install

**Option 1: one command, straight from GitHub (nothing is published to the npm registry).**

1. Install it:

```bash
npm install -g https://github.com/p32929/hopper/archive/refs/heads/master.tar.gz
```

2. Run it:

```bash
hopper
```

3. Open `http://localhost:3999`. Press `Ctrl+C` to stop it.

Set a password, port or folder with flags (or the settings below):

```bash
hopper --password 'something long' --port 8080 --root /srv/share
```

By default it can see the whole machine and starts in your home folder. Use `--root` to lock it to one folder. Run `hopper --help` for the list.

To pin a version, use a release instead of `master`, for example:

```bash
npm install -g https://github.com/p32929/hopper/archive/refs/tags/v2.1.0.tar.gz
```

To update, run the same install command again. To remove it:

```bash
npm uninstall -g hopper
```

Or run it once without installing: `npx github:p32929/hopper`.

**Option 2: clone and run.**

```bash
git clone https://github.com/p32929/hopper.git
cd hopper
node server.js
```

Then open `http://<server-ip>:3999`. Press `Ctrl+C` to stop it. Needs Node.js 18 or newer.

## Settings

| Setting | What it does | Default |
| --- | --- | --- |
| `PORT` (or `--port`) | Port to listen on | `3999` |
| `HOST` (or `--host`) | Address to listen on (`127.0.0.1` = this machine only) | `0.0.0.0` |
| `FM_ROOT` (or `--root`) | Lock the manager to one folder (it cannot go above it) | the whole machine |
| `FM_PASSWORD` (or `--password=...`) | Ask for this password before showing anything | no password |
| `FM_TRUST_PROXY` | Set to `1` or `true` behind a reverse proxy so the visitor's real address is used | off |

```bash
PORT=8080 FM_ROOT=/srv/share node server.js
```

A wrong setting (an unknown option, a missing value, a folder that does not exist, a port that is taken) stops the start with one line that says why.

## Password

```bash
FM_PASSWORD='something long' node server.js
# or
node server.js --password='something long'
```

On a computer that others use too, prefer `FM_PASSWORD`: options on the command line can be read by every program there. For a systemd service, put `FM_PASSWORD=...` in a file only you can read (`chmod 600`) and point to it with `EnvironmentFile=`.

Everyone then sees a sign-in page first, and nothing else (not even the app files) until the password is right. Sessions last 7 days, and there is a **Sign out** button.

**Wrong passwords are limited to 5.** On the 5th mistake the visitor's **IP address and browser** are both blocked for 7 days, and a blocked visitor gets nothing, not even with the correct password. The block list is kept in memory, so **restarting the server lifts every block**. Mistakes are counted per visitor, and a correct password resets that visitor's count.

Tips: use a long password, and put HTTPS in front of it (a reverse proxy such as Caddy or nginx) if you reach it over the internet, because the password is sent as typed. Behind a proxy set `FM_TRUST_PROXY=1` so blocking uses each visitor's real address: Hopper takes the **last** address in `X-Forwarded-For`, the one your own proxy added. Set it only when there really is a proxy in front.

**Other websites cannot use your Hopper.** A request that changes something is refused when it comes from another site. If your proxy changes the `Host` header, let it pass on the original one (nginx: `proxy_set_header Host $http_host;`), or uploads may be refused.

## Good to know

1. **Empty folders:** browsers leave them out when you use **Upload folder**. Drag the folder onto the page instead and they come along.
2. **Names in an old text encoding** (not UTF-8, seen on old Linux disks) are listed, but cannot be opened, renamed or deleted from Hopper; it says so. Rename them on the server first, for example with `convmv`.
3. **Your home folder, the `--root` folder and every folder above them** cannot be deleted, moved or renamed.
4. **Unfinished uploads** are kept as hidden `.hopper-....part` files, so they can go on after a break. Old ones (6 hours) are removed when Hopper cleans up or their folder is opened.
5. **Keys in a PDF preview:** after a click inside the PDF, the browser's own PDF viewer gets the keys, so you can type in a form or copy text. Move the mouse off the PDF and Escape and the arrow keys work for Hopper again.

## Tests

```bash
npm test            # API and password tests (no install needed)
npm install         # once, for the browser tests
npm run test:e2e    # real-browser tests (uses your installed Chrome)
```

Both can also run against a server that is already running: `BASE_URL=http://host:3999 npm run test:e2e`.

## When to use it

1. You need a quick file transfer without setting up FTP, SFTP or SSH.
2. You want a simple way to look after files on a home server, Raspberry Pi or VM.
3. You want full control over exactly where files land.

## When NOT to use it

1. **Without a password, when security matters.** Without `FM_PASSWORD` there is **no login**: anyone who can reach the port can read, upload, rename and delete files. Set a password, use it on a trusted network, or bind it with `HOST=127.0.0.1`.
2. When you need several users with their own permissions.

> Never expose it to the public internet without a password and HTTPS.

## License

MIT License — Copyright (c) Fayaz Bin Salam. See [LICENSE](LICENSE) for the full text.

## Contributing

Contributions are very welcome, thank you! Before you start on a pull request, please open an issue and tell me what you would like to add or change. That way we can agree on it first, and your time is not wasted on something that might not fit. Thanks for helping make Hopper better.

## You might also like

<p><a href="https://openstore.cc.cd/more/p32929/hopper/personal/0"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/hopper/personal/0-dark.svg"><img src="https://openstore.cc.cd/more/p32929/hopper/personal/0-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (1)"></picture></a><a href="https://openstore.cc.cd/more/p32929/hopper/personal/1"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/hopper/personal/1-dark.svg"><img src="https://openstore.cc.cd/more/p32929/hopper/personal/1-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (2)"></picture></a><br><a href="https://openstore.cc.cd/more/p32929/hopper/personal/2"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/hopper/personal/2-dark.svg"><img src="https://openstore.cc.cd/more/p32929/hopper/personal/2-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (3)"></picture></a><a href="https://openstore.cc.cd/more/p32929/hopper/personal/3"><picture><source media="(prefers-color-scheme: dark)" srcset="https://openstore.cc.cd/more/p32929/hopper/personal/3-dark.svg"><img src="https://openstore.cc.cd/more/p32929/hopper/personal/3-light.svg" width="50%" align="top" alt="More apps by p32929 on OpenStore (4)"></picture></a></p>

<p><a href="https://p32929.github.io/share/?repo=hopper"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-share-dark.svg"><img src="https://p32929.github.io/readme/footer-share-light.svg" width="50%" align="top" alt="Share this project with your friends in one click"></picture></a><a href="https://p32929.github.io/support/"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-support-dark.svg"><img src="https://p32929.github.io/readme/footer-support-light.svg" width="50%" align="top" alt="If you like my work and want to support me, feel free to support"></picture></a><br><a href="https://openstore.cc.cd/add"><picture><source media="(prefers-color-scheme: dark)" srcset="https://p32929.github.io/readme/footer-join-dark.svg"><img src="https://p32929.github.io/readme/footer-join-light.svg" width="100%" align="top" alt="Put your own apps on OpenStore: free, your listing lives in your own repo"></picture></a></p>

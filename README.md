# PageSnap — Book Scanner Prototype v0.3

A static, Android-first browser app for quickly capturing one book page at a time, automatically waiting for the next page, saving scans locally, and exporting a multi-page PDF.

## What this prototype does

- Uses the rear camera when the browser provides it.
- Starts automatic capture with one tap. It looks for a steady camera view, captures a page, then waits for a visible scene change before accepting the next page.
- Gives a beep/vibration (where the device/browser allows it).
- Saves each processed JPEG page immediately in IndexedDB on the device.
- Offers Auto enhance, Original color, Grayscale, and Black & white output modes.
- Uses multiple OpenCV.js detection passes (Canny edges, global thresholding, and adaptive thresholding) to find likely four-corner page outlines, crop them, and correct perspective when the page boundary is clear.
- Balances broad uneven lighting by estimating the page illumination field, then gently correcting shadowed areas while preserving ink and colour. A built-in JavaScript fallback still runs if OpenCV cannot load.
- Lets you delete pages and move them earlier/later before export.
- Exports all saved pages to one PDF; optional English OCR adds a nearly invisible text layer for searching/selecting recognized text.
- Provides a PWA manifest and a small service worker for caching the app shell.

## Important limitations — please read

This is an MVP/prototype, not a CamScanner replacement. Auto-capture is still based on image stability and scene-change detection. Page correction now uses OpenCV.js contour detection to look for a four-corner page boundary and perspective-warp the capture. It falls back to the original frame when it cannot find a convincing outline. This can fail when the page edge blends into the desk, the page is partly covered, the book is curved, or the lighting is poor. Illumination balancing can soften broad lighting differences, but it cannot reliably remove a hard hand shadow or deep spine shadow. Curved-page dewarping is **not** included. The advanced OpenCV page detector is NOT downloaded at startup. The app and camera remain interactive immediately; tap **Load page detector** in Scan settings only when you want advanced automatic cropping. If OpenCV cannot load, automatic perspective cropping is unavailable, but the built-in lighting-correction fallback and scanning/PDF features continue to work. The app does not guarantee every capture will finish in 3 seconds. The camera's still-photo resolution and capture speed depend on browser and phone support; it uses the browser's `ImageCapture` API when available, but falls back to a video frame if the still-photo request takes more than one second.

OCR is optional and can take a long time on 100–300 pages. The OCR and PDF libraries are loaded from a CDN, so exporting and OCR need an internet connection. Page images are stored locally in this browser; they are not uploaded by this app. Browser storage can be cleared by the user or the operating system, so export important documents.

## Run it

Camera access is restricted to secure contexts. Serve this folder from an HTTPS website, or from `localhost` during development. Opening `index.html` directly from a phone's file browser will generally not grant camera access.

### Quick local test on a computer

```bash
cd pagesnap_app
python -m http.server 8000
```

Open `http://localhost:8000` in a desktop browser for a UI test. For actual phone camera use, publish it to an HTTPS host.

### Publish with GitHub Pages

1. Create a new GitHub repository.
2. Upload the contents of this folder to the repository root (the `index.html` file must be at the root).
3. In the repository, open **Settings → Pages**.
4. Choose **Deploy from a branch**, select the `main` branch and `/ (root)`, then save.
5. Wait for GitHub Pages to publish the site, then open the provided `https://...github.io/...` address on your Android phone using Chrome.
6. Allow camera permission. Use the browser menu's **Install app** or **Add to Home screen** option if you want an app-like icon.

## Test workflow

1. Open the HTTPS site in Chrome on Android.
2. Tap **Start scanning** and grant camera access.
3. Place one page in the guide and hold still until the capture feedback happens.
4. Lift the phone, turn the page, bring the next page into view, and hold still.
5. Confirm the page counter and thumbnail increase after each capture.
6. Press **Finish & export** and check the PDF.
7. Test delete/reorder before relying on it for a large textbook.

## Next engineering milestone

The next quality milestone is a manual crop/rotate correction screen for pages where automatic corner detection fails, followed by curved-page dewarping. For dependable speed and camera control at scale, a native Android camera pipeline (CameraX) is still the stronger long-term route. An iOS build can follow after the Android workflow is validated.


## Version 0.3 changes

- Page detection now evaluates edge, Otsu/global threshold, and adaptive-threshold contours rather than relying on one Canny contour pass. Candidate outlines are checked for size, angle, shape and edge support before cropping.
- Perspective output dimensions now average opposite sides to reduce skewed stretching.
- Uneven-lighting correction now estimates broad illumination and applies gentle shadow balancing; it is no longer just a CLAHE contrast boost.
- OpenCV loading now tries stable and current package builds across two CDNs and reports whether the engine is actually ready.
- Capture feedback explains whether the page was straightened or saved uncropped, and whether lighting needed correction.


## Version 0.4 — startup responsiveness fix

- Removed automatic OpenCV.js loading from app startup. The previous release injected a large external WebAssembly-backed script as soon as the page initialized, which could leave mobile browsers appearing to load or become temporarily unresponsive.
- Removed the OpenCV wait from the Start scanning action. Camera startup and automatic capture begin as soon as camera access is ready.
- Added an explicit **Load page detector** control in Scan settings. Advanced perspective correction is optional; if the library is unavailable, scanning, local autosave, and built-in lighting correction remain usable.
- Shortened the external fallback list and detector initialization timeout.
- Bumped the service-worker cache to v4 so deployed browsers replace the older cached app shell.

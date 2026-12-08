# PageSnap — Book Scanner Prototype v0.5

Android-first browser/PWA book scanner. Existing local scan data is preserved by keeping the IndexedDB database name `pagesnap-local-v1`.

## v0.5 fixes

- Automatic page detector loading now starts when the user starts scanning (not by relying on a separate manual button).
- OpenCV initialization supports both Promise-based `@techstark/opencv-js` releases and older runtime-callback builds. The prior code checked only for a ready global object and could silently treat a Promise as an unavailable detector.
- A capture waits at most 2.4 seconds for the background detector. If initialization takes longer, the image is still saved quickly and clearly marked as needing reprocessing; it is not falsely labelled corrected.
- Page candidate scoring penalizes very wide, large contours likely to be an entire two-page book spread, favoring a single page. This is a heuristic, not a guarantee; frame one page at a time for best results.
- Lighting correction is more conservative, protects dark print from the gain, and avoids the extra global contrast boost that could wash out already-bright paper.
- Added a **Reprocess saved pages** button so older uncropped captures can be processed without deleting and recapturing them.
- The thumbnail now shows the entire captured/processed image (`object-fit: contain`) so its visible contents match the PDF page.
- Fixed the review panel empty state appearing at the same time as saved page cards.
- Local saved size now reports the actual combined Blob size in KB/MB instead of a coarse browser usage estimate that can round small scans down to 0 MB.
- PDF export embeds the exact `page.blob` used by the thumbnail, so both display and export use the same processed image. Before export, PageSnap warns if any saved pages have no confirmed perspective correction.

## How processing works

1. The camera starts while OpenCV downloads/initializes in the background.
2. Once a page is stable, PageSnap captures the image. It gives an already-loading detector up to 2.4 seconds to become ready so it does not hold up the scan session.
3. If the detector is not ready in that short window, it saves the image unmodified for perspective and marks it for later reprocessing. Once the detector is ready, use **Reprocess saved pages**. If ready, it searches for a plausible four-corner single-page outline and applies perspective correction only when confidence checks pass.
4. It gently balances broad illumination and applies the selected appearance mode.
5. The final JPEG Blob is saved to IndexedDB. That same Blob is used for the review thumbnail and PDF export.

The page detector is loaded from the pinned `@techstark/opencv-js` distribution using jsDelivr, with unpkg and an older release as fallbacks. A first-time download is required. The app and camera interface do not block while it loads, but the first page may take longer to process. The page image is not uploaded to a server.

## Update existing GitHub Pages deployment

1. Download and extract the v0.5 ZIP.
2. Replace all files in the GitHub repository with the extracted files, keeping the directory structure and placing `index.html` at the repository root.
3. Commit the change and allow GitHub Pages to publish.
4. Close old PageSnap tabs, reopen the site and refresh once. The service worker cache is versioned as v5.
5. Your previous pages remain in the same local IndexedDB database. In **Your pages**, tap **Reprocess saved pages** to process the older photos.

Do **not** clear Chrome site data, because that would erase locally saved scans.

## Testing checklist

- Start scanning: confirm camera starts and page detector status changes to ready or gives an explicit failure.
- Hold a single page in frame: confirm the scan card says “Page cropped and straightened” when correction succeeds.
- Check that the thumbnail shows the full resulting page, not a center-cropped preview.
- Export a PDF and compare the PDF page with the thumbnail; they should match because they use the same stored Blob.
- Try an open two-page spread: the detector should reject a very wide spread when it can identify a single page, but the user should still frame one page for best results.
- Try uneven lighting: check that the text remains dark and highlights are not made brighter by an extra contrast pass.

## Checks performed

- `node --check app.js` passes.
- A small runtime harness confirms that the detector loader handles both Promise-based OpenCV modules and older callback-style runtime initialization.
- The contour scoring and perspective geometry were checked against a synthetic tilted single-page image using the equivalent OpenCV contour/warp steps. This is a synthetic test, not a validation of the Android camera feed.
- The supplied screenshot shows an uncorrected full open-book/table image; its low-resolution thumbnail is not suitable as a reliable raw-frame detector test.

## Important limitations

This remains a browser prototype, not a CamScanner-equivalent scanner. Four-corner contour detection can still fail on curved pages, weak page/table contrast, pages clipped by the camera frame, strong glare, hand shadows, or a page edge hidden by the book spine. It cannot recover details that are clipped to pure white by glare. The detector is heuristic and has not been validated on the user's actual raw camera frames or physical Android device. A native Android CameraX implementation and a trained document-boundary/dewarping model would be the next step for more consistent results. The app does not guarantee every capture will be processed in three seconds, especially the first one while OpenCV loads.

The PDF engine and optional OCR are loaded from CDNs during export. OCR applies to printed English text and can take substantial time on 100–300 pages. Export important PDFs before clearing browser data or changing devices.

## Run locally

Serve the folder over HTTPS or localhost. Camera access is not generally available from a local `file://` URL.

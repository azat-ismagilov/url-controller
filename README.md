# url-controller

```java -jar url-controller.jar -port=8080```

How to use:
1) Download and deploy jar from releases.
2) Go to /. You can add parameters for group and name, for example /?group=default&name=main
3) Go to /admin and control your displays.

This app saves its settings into ```content-presets.json```, ```client-presets.json```. Media is loaded from ```media``` folder. 

Example config can be found in ```example``` folder.

## Media management

Open **Media** from the control panel or visit `/admin/media/` to upload, replace and delete files. The app stores files in `media/` and serves them publicly under `/media/`. The management API uses the existing admin authentication when it is enabled. Uploads of MP4, WebM, PNG, JPEG, GIF and WebP are limited to 512 MB per file. If you use a reverse proxy, set its request body limit to match. You can mount the writable `media/` directory on a separate volume.

If the UI is served from a different origin or behind a TLS-terminating reverse proxy, set `MEDIA_ALLOWED_ORIGIN` to its public origin. With a custom Ktor configuration file, set `media.allowedOrigin` there.

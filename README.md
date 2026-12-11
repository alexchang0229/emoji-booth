# Emoji Booth

A photo booth in the browser for making Slack emojis: take a photo or a short clip with your camera, then save a 128×128 PNG or looping GIF.

**Live:** https://alexchang0229.github.io/emoji-booth/

- Photo or clip mode, with an optional 3 s timer. With no timer, clips keep the moment before you press, like a Live Photo.
- Outputs: Still (PNG), Loop and Boomerang (GIF), auto-shrunk to fit Slack's 128 KB limit.
- Background removal (Remove / Sticker) using MediaPipe's selfie segmenter, running on your device.
- Effects (Party, Shake, Spin, Bounce, Jam, Tilt, Flip, Zoom), filters, shapes and captions.

Everything runs locally in the browser; photos are never uploaded.

## Run locally

```
python3 -m http.server 8000
```

Then open http://localhost:8000. The camera needs https or localhost, so opening `index.html` as a file won't work.

## Credits

`vendor/mediapipe/` contains [@mediapipe/tasks-vision](https://www.npmjs.com/package/@mediapipe/tasks-vision) 1.3.0 and the selfie segmenter model, both Apache-2.0 (see `vendor/mediapipe/LICENSE`). The GIF encoder in `gif-encoder.js` is written from scratch.

# laser-flightcheck
## photo to laser engraving converter

Turns a photo into a pattern of dots a laser can engrave. Works with any laser, and with any software that can engrave an image. Runs entirely in the browser, nothing gets uploaded anywhere.

Use it here: https://spacetrashlabs.github.io/laser-flightcheck/

You can also download the files and open `index.html`. There is nothing to install.

**_What it does_**

- Crops to any shape, or to a fixed one like square or 5 × 7
- Removes the background, with a brush to fix anything it gets wrong
- Adds a cut line around the piece: a rectangle, an oval, or a line that follows the subject at whatever distance you set
- Resizes the photo to exactly one pixel per laser dot, for whatever size and DPI you pick
- Sets brightness, shadows, contrast and sharpness for you, with sliders if you disagree
- Handles materials that burn dark (wood, leather) and ones that mark light (slate, coated metal), so you never have to invert anything
- Allows for burned dots being wider than the space between them, so dark areas keep their detail instead of filling in
- Shows an estimate of the finished engraving, and a close view of every dot
- Saves a 1-bit PNG with the DPI built in, an SVG with the picture and cut line together, or a LightBurn project with pass-through already on and the cut on its own layer

**Test card**

Every laser burns a different size dot, and so does every material. The Test card tab makes a small card to engrave on scrap. Tell the page which squares came out visible and which came out solid, and it uses your laser's real numbers from then on. Until you do that, it is working from a guess.

There are no machine presets. You enter your own speed and power, because nobody else's numbers will be right for your laser.

**Using the PNG in other software**

Keep the image at the size it opens at, set the same DPI the page shows, and turn off the software's own dithering. If it lets you resize or re-dither the image, the dots get scrambled.

**Cut lines**

The LightBurn file engraves first and cuts second. If you use LightBurn, take that file and not the SVG, because LightBurn draws the SVG's picture over its cut line and may load the line as a fill. The SVG is for everything else. Its cut line is red, and you set the cutting speed and power in your own software.

Anything outside the cut line is left unburned. Holes inside a subject, like the gap in a bent arm, are not cut.

**Privacy**

There is no server. The page makes no outside requests, not even for fonts, and its security policy blocks scripts from sending data anywhere. Removing a background happens on your own computer too: the first time you use it, the page loads a 2 MB model from this same site. Your laser settings are remembered in your browser. Photos are not.

**What has been checked**

LightBurn 1.4.04 opens the files the right way up, at the right size, with pass-through on and the cut line in the right place around the picture. Inkscape 1.2 opens the SVG the same way. The page has been run in Chrome and Firefox. The preview, the test card math and the cut lines have not been compared with a real burn yet.

**For anyone changing the code**

- `engine.js` has all the image work and no page code. The dots come from error diffusion with a printer dot model (Pappas and Neuhoff), which counts the area each burn really covers.
- `background.js` finds the subject. It runs the small version of U-2-Net and then lines the edge up with the photo. `model/u2netp.js` holds the weights and only loads when someone uses it.
- `app.js` is the page. It runs both of those in a worker so the sliders stay smooth.
- `tools/` has the source for the compiled convolution inside `background.js`, and the script that packed the model. You only need them to change either one.
- `npm test` runs the tests. It needs Node 22 or newer and installs nothing.
- LightBurn stores embedded pictures bottom row first. If you write them the usual way round they load upside down.

**License**

GPL-3.0. The Barlow fonts in `fonts/` are under the SIL Open Font License. The background model in `model/` is [U-2-Net](https://github.com/xuebinqin/U-2-Net) by Xuebin Qin and others, under the Apache License 2.0.

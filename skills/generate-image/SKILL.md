---
name: generate-image
description: Generate new raster images, edit existing ones and make short animated GIFs via fal.ai (GPT Image 2.5 and 2.6, Nano Banana 3) — illustrations, product photos, hero art, UI mockups, background removal, a looping animated mascot, sticker, icon or loader. Use whenever the user asks to generate/create/make an image, produce a photo or illustration for a page, get a before/after edit of an existing image ("add X", "remove Y", "change the color of Z" while keeping everything else the same), strip/remove a background, or make or animate something as a GIF — even if they don't say "fal.ai" or name a model, and also when they do name one ("with Nano Banana", "use GPT Image"). For logos, icons, or anything that should ship as SVG, prefer the generate-svg skill; for real footage or anything longer than a couple of seconds, generate-video.
compatibility: Claude Code with Bun 1.4 or later and a fal.ai API key in FAL_KEY.
---

# generate-image

Wraps fal.ai image generation/editing behind one CLI: `${CLAUDE_SKILL_DIR}/scripts/generate-image.ts`.
Requires a fal.ai key in `FAL_KEY` — if it's missing the script exits with a clear error, ask the user to export it in their shell — never ask them to paste the key into the chat.

Run it with Bash, e.g.:

```
bun ${CLAUDE_SKILL_DIR}/scripts/generate-image.ts generate --prompt "..." --output ./out.png
```

If the shell says `bun` isn't found, Bun isn't installed. Stop and ask the user to install it from
https://bun.com/docs/installation and restart Claude Code. Don't replace the script with other tools or
code of your own: the checks it runs before a paid call and on the result would be lost.

The script prints the final path, dimensions, and byte size — that's the confirmation the file exists; no need for a separate `ls`/read-back step unless you need to inspect pixels.

Files you make only to inspect a result (crops, alpha masks, previews) go in the project's work
folder: `media-generation/` inside the project's own scratch folder if it has one (`.scratch/`,
`tmp/`), otherwise `.media-generation/` holding a `.gitignore` that contains `*`, so git never sees
it. Never `/tmp` or a folder next to the project.

## generate — text to image

```
generate-image.ts generate --prompt "<description>" --output <path>
  [--model gpt-image-2.5|gpt-image-2.6|nano-banana-3|nano-banana-2.1] [--aspect-ratio 1:1|2:3|3:2|3:4|4:3|4:5|5:4|9:16|16:9|21:9]
  [--quality low|medium|high|xhigh|max] [--resolution 1K|2K|4K] [--reasoning low|medium|high]
  [--remove-background] [--format jpeg|png|webp] [--output-quality 1-100] [--max-width N]
  [--frames 2-16] [--frame-duration 20-2000]      # only with a .gif output, see "Animated GIF"
```

**If the user names a model, use it** ("with Nano Banana", "via GPT Image"). Otherwise pick:

| Model | Cost (~1 MP) | Pick it for |
|---|---|---|
| `gpt-image-2.5` (default) | `--quality low` ~\$0.006 · `medium` (default) ~\$0.013 · `high` ~\$0.05 · `max` ~\$0.21 | almost everything at `low` and `medium`: hero art, illustrations, product shots, readable text, posters, UI mockups, diagrams |
| `gpt-image-2.6` | `low` ~\$0.025 · `medium` ~\$0.04 · `high` ~\$0.05 · `max` ~\$0.21 | animated GIFs (the only model that makes them), anything at `high` or above (same price as 2.5 there, and it ranks first for both generation and editing), dense text or a crowded layout that 2.5 got wrong, or when the user asks for it |
| `nano-banana-3` | `--resolution 1K` (default) ~\$0.04 · `2K` ~\$0.06 · `4K` ~\$0.13 | images that must be physically large (2K/4K for print or full-bleed retina heroes), the same character or product kept consistent across several images, and photoreal scenes where a second opinion helps. `nano-banana-2.1`, the previous version at the same price, still works when the user asks for it |

GPT Image quality: `low` for drafts and peripheral filler, `medium` for normal page images, `high` when text in the image or fine detail is the point, `max` only when the user asks for the very best. At `low` and `medium` 2.6 costs three to four times what 2.5 does, and for an ordinary page image the difference rarely shows, so stay on the default there. The pixel count stays around 1 MP; for more pixels use `nano-banana-3 --resolution 2K/4K` — there is no separate upscale tool.

`--reasoning` (gpt-image-2.6 only) sets how much the model plans before it draws; it plans the most when the flag is left out. `low` is quicker and suits a focused change to an existing image (more planning can bring changes nobody asked for); keep the default for dense text, infographics and scenes where several things must relate correctly.

**Wrong tool for vector deliverables:** everything here outputs raster pixels. A logo, icon set, or favicon that should scale cleanly belongs to the `generate-svg` skill (true SVG output).

A still is always re-encoded on save in the format of the `--output` extension (`.jpg`/`.jpeg`, `.png` or `.webp`; anything else but `.gif` is rejected). `--format` is optional and must agree with the extension. Quality defaults to 85 — a ~1MP JPEG lands ~150–400KB. Use `--output-quality` / `--max-width` to control size directly instead of a separate resize/convert pass (see the `process-image` skill for that).

`--quality` only applies to the GPT Image models and `--resolution` only to the Nano Banana models; passing either to the other model is an error. Unknown models, aspect ratios and out-of-range numbers fail before anything is sent, so nothing is billed for a typo.

The script prints the saved path, dimensions, actual format and size, plus a temporary `Result URL` that can be passed straight to `--image-url` of a follow-up `edit` or `remove-background`.

**A paid result is never lost.** As soon as fal.ai accepts a job the script prints its request ID and a ready `resume --model … --request-id … --output …` command on stderr. If the download fails or the run is interrupted, run that command — it fetches the already-paid result. Don't rerun the original command: that generates (and bills) again.


`--remove-background` saves a transparent cutout — use for banner subjects, product shots, stickers. The output must be `.png` or `.webp` — a `.jpg` output is rejected up front, since JPEG has no alpha channel.

- **With the GPT Image models and `nano-banana-3` the model draws the transparency itself**, in the same call and with no separate removal step. Glass, smoke and soft shadows can come back see-through and fur keeps its fine edge, which a cutout made afterwards can't do; how transparent the glass ends up is the model's call, so say so in the prompt when it matters ("the glass is see-through"); GPT Image does see-through glass better than Nano Banana. The script adds the words that make it draw the subject alone (unless the prompt already says "transparent"), so describe only the subject: a scene, a surface or a table in the prompt comes back as part of the picture.
- **The script checks that the result really is a cutout.** If the model painted a full picture anyway, or `--model nano-banana-2.1` is used (it has no transparent output), the background is removed in a second step with Bria (extra ~\$0.018; the script says when this happened). That step keeps the main subject with a hard edge and fills glass in.
- Look at the cutout over the page's colour before showing it. If an unwanted surface or shadow came along, cut it again from the saved file with `remove-background --source … --keep "<the subject>"`.

If background removal returns nothing, the script fails (it never saves the opaque original as if it were a cutout) and prints a `remove-background --image-url …` command that retries only the removal.

## Animated GIF — a short loop from a prompt or from an existing image

Give `generate` or `edit` an `--output` ending in `.gif` and gpt-image-2.6 returns an animation instead of a still (the model is picked for you; naming another one is an error):

```
generate-image.ts generate --prompt "<subject, how it moves, how the loop closes>" --output <path>.gif
generate-image.ts edit --prompt "<what moves in this picture>" --source <image> --output <path>.gif
  [--frames 2-16] [--frame-duration 20-2000] [--aspect-ratio …] [--quality …]
```

- **What it is good for:** a small flat or illustrated loop — an animated mascot, sticker, icon, loader, a logo that comes alive. It is 2 to 16 drawn frames (9 by default, 200 ms each), not footage: for a photographic scene, smooth motion or anything over about three seconds use the `generate-video` skill.
- **`edit` animates a picture that already exists** and keeps its drawing, so it is the way to bring an existing mascot or illustration to life. Frames take the shape of the source.
- **Prompt** the subject, the motion and the loop: say what moves, and that the last frame returns to the first pose. Name the page's background colour as the backdrop — a GIF can't be cut out afterwards (`--remove-background` is refused), and its own transparency has hard jagged edges. The drawn backdrop can land a shade off the hex you named, which shows as a faint square on the page: compare a corner pixel with the page colour.
- **Size and cost:** each frame is about 512×512 px in the shape of `--aspect-ratio`. The whole animation is billed as one sheet of frames: ~\$0.04 at `--quality low` and ~\$0.06 at `medium` for 9 frames, about half more for 16. Draft at `low`.
- **Check it before showing it** with the `process-video` skill: `sheet --source x.gif` lays the frames side by side, so a pose that jumps or a loop that doesn't close is easy to see.
- **For the page**, a GIF is heavy (several hundred KB for nine small frames). Keep it where only an image works (a README, an email); on a site, `process-video encode --source x.gif --output x.webm` gives a looping `<video autoplay loop muted playsinline>` about a tenth of the size.

The file is saved exactly as the model returned it, so `--format`, `--output-quality` and `--max-width` don't apply.

## edit — instruction-based edit of an EXISTING image

The only way to get a true before/after of the *same* image — `generate` always draws a new subject, so two generations never share the same scene/face/product. Use `edit` to add, remove, or change one detail while everything else stays put.

```
generate-image.ts edit --prompt "<what to change>" --output <path>
  (--source <path> | --image-url <url>)
  [--model gpt-image-2.5|gpt-image-2.6|nano-banana-3|nano-banana-2.1] [--quality low|medium|high|xhigh|max]
  [--resolution 1K|2K|4K] [--reasoning low|medium|high] [--no-match-source-size]
  [--format jpeg|png|webp] [--output-quality 1-100]
```

Pass exactly one of `--source` or `--image-url`. A local source is read and checked before the paid call.

Describe only the change ("add extended eyelashes", "remove the logo from the mug", "make the walls sage green") — the rest of the image is preserved by the model. `gpt-image-2.5` is the default (same quality tiers and prices as `generate`); `gpt-image-2.6` follows the same rule as there, and with it `--reasoning low` keeps a small change small. Use `nano-banana-3` when the user asks for Nano Banana or the result must be 2K/4K.

By default a result that came back larger than a local `--source` is shrunk to the exact source dimensions so a before/after pair lines up. It is never stretched to a different aspect ratio and never upscaled — that would fake detail the model didn't produce; the script keeps the native frame and says so. Editing a large source (say a 4K master)? Use `--model nano-banana-3 --resolution 2K` or `4K`, otherwise the edit comes back at ~1K. Pass `--no-match-source-size` to always keep the raw edited frame. Not applied with `--image-url`.

## remove-background — cut out an existing image

```
generate-image.ts remove-background --output <path>.png|.webp
  (--source <path> | --image-url <url>)
  [--format png|webp] [--output-quality 1-100] [--max-width N] [--keep "<what to keep>"]
```

Works on any existing photo or picture, including photos of people. Bria keeps what it judges to be the main subject. When the image has several people or objects, or the user names what to keep, pass `--keep` with a short plain-English description: `--keep "only the woman on the left"`, `--keep "the person and the dog"`, `--keep "without the lamp"`. It costs ~\$0.03 instead of ~\$0.018.

Uses Bria RMBG 2.0 (~\$0.018/image), outputs a cutout with transparency — for product photos, compositing, or isolating a subject in an image you already have. If you're about to *generate* a new image that needs a transparent background, use `generate --remove-background` instead: the model then draws the transparency itself, which beats removing a background afterwards.

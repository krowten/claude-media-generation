#!/usr/bin/env bun
// Image generation and editing: GPT Image 2.5 and 2.6 (which also animates GIFs), Nano Banana 3 and 2.1
// and Bria background removal. Argv in, a verified image file on disk out.
import type { Model as ModelKey } from '../../../lib/models'
import type { ResultFile } from '../../../lib/provider'

import { parseArgs } from 'node:util'
import { Image, inflateSync, write } from 'bun'

import { fail, intArg, oneOf, oneSource } from '../../../lib/cli'
import { download, exitOnError, firstFile, localImage, resumeRequest, runModel } from '../../../lib/provider'

const ASPECT_RATIOS = ['1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'] as const
const MODELS = ['gpt-image-2.5', 'gpt-image-2.6', 'nano-banana-3', 'nano-banana-2.1'] as const
// `resume` only accepts this script's own models, so a mistyped key fails with a clear message.
const RESUME_MODELS = [
  'gpt-image-2.5',
  'gpt-image-2.5-edit',
  'gpt-image-2.6',
  'gpt-image-2.6-edit',
  'nano-banana-3',
  'nano-banana-3-edit',
  'nano-banana-2.1',
  'nano-banana-2.1-edit',
  'remove-background',
] as const satisfies readonly ModelKey[]
const QUALITIES = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const RESOLUTIONS = ['1K', '2K', '4K'] as const
const REASONING = ['low', 'medium', 'high'] as const
const IMAGE_FORMATS = ['jpeg', 'png', 'webp', 'gif'] as const

type AspectRatio = (typeof ASPECT_RATIOS)[number]
type Model = (typeof MODELS)[number]
type Quality = (typeof QUALITIES)[number]
type Resolution = (typeof RESOLUTIONS)[number]
type ImageFormat = (typeof IMAGE_FORMATS)[number]

// GPT Image has no aspect_ratio param - it takes exact pixel dimensions with both
// edges multiples of 16. Derive them for any W:H ratio, targeting ~1MP (cost scales
// with pixels), so the requested ratio is honored exactly.
const GPT_IMAGE_TARGET_PIXELS = 1024 * 1024

function gptImageSize(aspectRatio: AspectRatio): { width: number; height: number } {
  const [w = 1, h = 1] = aspectRatio.split(':').map(Number)
  const unit = Math.max(1, Math.round(Math.sqrt(GPT_IMAGE_TARGET_PIXELS / (w * h * 16 * 16))))
  return { width: w * unit * 16, height: h * unit * 16 }
}

// A GIF is billed as one sheet holding every frame, so frames stay near 512x512 worth of pixels.
// Both edges must be multiples of 16, like every GPT Image size.
const GIF_FRAME_PIXELS = 512 * 512

function gifFrameSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.sqrt(GIF_FRAME_PIXELS / (width * height))
  const snap = (side: number) => Math.max(16, Math.round((side * scale) / 16) * 16)
  return { width: snap(width), height: snap(height) }
}

// Only gpt-image-2.6 animates, so a .gif output picks it unless another model was named.
function modelFor(modelFlag: string | undefined, format: ImageFormat): Model {
  return oneOf('model', modelFlag ?? (format === 'gif' ? 'gpt-image-2.6' : 'gpt-image-2.5'), MODELS)
}

// Each model has one knob for quality and cost: GPT Image its quality tier, Nano Banana its
// output resolution. Passing the other model's knob is an error, not a silent no-op.
function modelSettings(
  model: Model,
  quality: string | undefined,
  resolution: string | undefined,
  reasoning: string | undefined,
): { quality: Quality; reasoning_effort?: (typeof REASONING)[number] } | { resolution: Resolution } {
  const isGpt = model.startsWith('gpt-image')
  if (quality !== undefined && !isGpt) fail('--quality only applies to the gpt-image models')
  if (resolution !== undefined && isGpt) fail('--resolution only applies to the nano-banana models')
  if (reasoning !== undefined && model !== 'gpt-image-2.6') fail('--reasoning only applies to --model gpt-image-2.6')
  if (!isGpt) return { resolution: oneOf('resolution', resolution ?? '1K', RESOLUTIONS) }
  return {
    quality: oneOf('quality', quality ?? 'medium', QUALITIES),
    ...(reasoning !== undefined ? { reasoning_effort: oneOf('reasoning', reasoning, REASONING) } : {}),
  }
}

// The request fields of an animated GIF, or nothing for a still. Flags that only mean something
// for one of the two are refused for the other before anything is paid for.
function animation(
  format: ImageFormat,
  model: Model,
  flags: { frames?: string; 'frame-duration'?: string; 'output-quality'?: string; 'max-width'?: string },
): { output_format: 'gif'; frame_count: number; frame_duration_ms: number } | undefined {
  if (format !== 'gif') {
    if (flags.frames !== undefined || flags['frame-duration'] !== undefined)
      fail('--frames and --frame-duration need a .gif output')
    return undefined
  }
  if (model !== 'gpt-image-2.6') fail(`A .gif output needs --model gpt-image-2.6; ${model} only makes still images`)
  if (flags['output-quality'] !== undefined || flags['max-width'] !== undefined)
    fail("--output-quality and --max-width don't apply to a .gif: it is saved as the model returns it")
  return {
    output_format: 'gif',
    frame_count: intArg('frames', flags.frames, 2, 16) ?? 9,
    frame_duration_ms: intArg('frame-duration', flags['frame-duration'], 20, 2000) ?? 200,
  }
}

async function generateImage(
  prompt: string,
  aspectRatio: AspectRatio,
  model: Model,
  settings: ReturnType<typeof modelSettings> & { background?: 'transparent' },
  gif: ReturnType<typeof animation>,
): Promise<ResultFile | undefined> {
  if (!model.startsWith('gpt-image'))
    return firstFile(await runModel(model, { prompt, aspect_ratio: aspectRatio, num_images: 1, ...settings }))
  const [w = 1, h = 1] = aspectRatio.split(':').map(Number)
  const imageSize = gif ? gifFrameSize(w, h) : gptImageSize(aspectRatio)
  return firstFile(await runModel(model, { prompt, image_size: imageSize, num_images: 1, ...settings, ...gif }))
}

// Appended to the prompt when generating for background removal: a flat
// high-contrast backdrop gives RMBG a clean cutout with smooth edges.
const BG_REMOVAL_PROMPT_HINT =
  'Plain solid uniform light-gray studio background, high contrast with the subject, ' +
  'no shadows, no gradients, subject fully inside the frame with margins on all sides.'

// GPT Image draws transparency itself, and keeps glass see-through and fur soft where a cutout
// made afterwards can't. Without these words it paints a whole scene and clears only the corners.
const TRANSPARENT_PROMPT_HINT =
  'The subject alone, isolated on a fully transparent background: no scene, no surface, no backdrop, ' +
  'nothing else in the frame, with a margin on every side.'

// A subject standing free leaves well over half the frame clear; a scene with cleared corners
// leaves about a fifth, and an image that only turned translucent leaves nothing.
const MIN_TRANSPARENT_SHARE = 0.25
const THUMBNAIL_SIDE = 32

// Bun.Image gives no pixel access, so the alpha channel is read from a small PNG copy:
// 8-bit RGBA rows, each behind one of PNG's five predictor filters.
async function transparentShare(bytes: Uint8Array): Promise<number> {
  const side = THUMBNAIL_SIDE
  const png = Buffer.from(await new Image(bytes).resize(side, side, { fit: 'fill' }).png().bytes())
  if (png[24] !== 8 || png[25] !== 6) return 0 // no alpha channel at all
  const idat = png.indexOf('IDAT') + 4
  const data = inflateSync(png.subarray(idat + 2, idat + png.readUInt32BE(idat - 8))) // past the zlib header
  const stride = side * 4
  const pixels = new Uint8Array(stride * side)
  let transparent = 0
  for (let y = 0; y < side; y++) {
    const filter = data[y * (stride + 1)] ?? 0
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? pixels[y * stride + x - 4]! : 0
      const up = y > 0 ? pixels[(y - 1) * stride + x]! : 0
      const upLeft = x >= 4 && y > 0 ? pixels[(y - 1) * stride + x - 4]! : 0
      const p = left + up - upLeft
      const paeth =
        Math.abs(p - left) <= Math.abs(p - up) && Math.abs(p - left) <= Math.abs(p - upLeft)
          ? left
          : Math.abs(p - up) <= Math.abs(p - upLeft)
            ? up
            : upLeft
      const predicted = [0, left, up, (left + up) >> 1, paeth][filter] ?? 0
      const value = (data[y * (stride + 1) + 1 + x]! + predicted) & 255
      pixels[y * stride + x] = value
      if (x % 4 === 3 && value < 128) transparent++
    }
  }
  return transparent / (side * side)
}

// `keep` tells Bria in plain words what the cutout should hold ("only the woman", "without the lamp").
async function removeBackgroundFromUrl(imageUrl: string, keep?: string): Promise<ResultFile | undefined> {
  return firstFile(await runModel('remove-background', { image_url: imageUrl, ...(keep ? { prompt: keep } : {}) }))
}

// The output extension decides the encoding; --format is optional and must agree with it.
function outputFormat(outputPath: string, formatFlag: string | undefined, needsAlpha = false): ImageFormat {
  const ext = outputPath.split('.').pop()?.toLowerCase()
  const format = ext === 'jpg' ? 'jpeg' : IMAGE_FORMATS.find(f => f === ext)
  if (!format) fail(`--output must end in .jpg, .jpeg, .png, .webp or .gif, got ${outputPath}`)
  if (formatFlag !== undefined && oneOf('format', formatFlag, IMAGE_FORMATS) !== format)
    fail(`--format ${formatFlag} conflicts with the .${ext} extension of --output`)
  if (needsAlpha && format !== 'png' && format !== 'webp')
    fail(`A cutout needs a .png or .webp output: ${format.toUpperCase()} can't hold its transparency`)
  return format
}

async function saveImage(
  sourceUrl: string,
  outputPath: string,
  opts: { format: ImageFormat; quality?: number; maxWidth?: number; matchSize?: { width: number; height: number } },
): Promise<{ width: number; height: number; bytes: number; format: string }> {
  const bytes = await download(sourceUrl)
  let img = new Image(bytes)
  const source = await img.metadata().catch(() => fail(`The file at ${sourceUrl} is not an image`))
  const { width, height } = source

  // Re-encoding would keep only the first frame, so an animation is written as it arrived.
  if (opts.format === 'gif') {
    if (source.format !== 'gif')
      fail(`The file at ${sourceUrl} is a still ${source.format}, not an animation — save it as .png or .webp`)
    return { width, height, bytes: await write(outputPath, bytes), format: 'gif' }
  }

  if (opts.matchSize) {
    // Shrinking to the source size is safe; stretching to another aspect ratio or upscaling
    // would only fake detail the model didn't produce, so those cases keep the native output.
    const target = opts.matchSize
    const sameAspect = Math.abs(width / height - target.width / target.height) < 0.01
    if (sameAspect && target.width <= width) img = img.resize(target.width, target.height, { fit: 'fill' })
    else if (target.width !== width || target.height !== height)
      console.error(
        `Note: kept the model's native ${width}x${height} instead of matching the source ${target.width}x${target.height}` +
          (sameAspect
            ? ' (upscaling adds no detail — nano-banana-3 with --resolution 2K/4K returns more pixels)'
            : ' (different aspect ratio, would distort)'),
      )
  } else if (opts.maxWidth && width > opts.maxWidth) {
    img = img.resize(opts.maxWidth, undefined, { fit: 'inside' })
  }

  const quality = opts.quality ?? 85
  const { format } = opts
  const encoded = format === 'png' ? img.png() : format === 'webp' ? img.webp({ quality }) : img.jpeg({ quality })
  const written = await encoded.write(outputPath)

  const saved = await new Image(outputPath).metadata()
  return { width: saved.width, height: saved.height, bytes: written, format: saved.format }
}

function report(
  action: string,
  outputPath: string,
  sourceUrl: string,
  saved: { width: number; height: number; bytes: number; format: string },
) {
  console.log(
    `${action} ${outputPath} (${saved.width}x${saved.height} ${saved.format}, ${Math.round(saved.bytes / 1024)}KB)`,
  )
  console.log(`Result URL (temporary, usable as --image-url): ${sourceUrl}`)
}

async function main() {
  const [command, ...rest] = process.argv.slice(2)

  if (command === 'generate') {
    const { values } = parseArgs({
      args: rest,
      options: {
        prompt: { type: 'string' },
        output: { type: 'string' },
        model: { type: 'string' },
        'aspect-ratio': { type: 'string', default: '1:1' },
        quality: { type: 'string' },
        resolution: { type: 'string' },
        reasoning: { type: 'string' },
        frames: { type: 'string' },
        'frame-duration': { type: 'string' },
        'remove-background': { type: 'boolean', default: false },
        format: { type: 'string' },
        'output-quality': { type: 'string' },
        'max-width': { type: 'string' },
      },
    })
    if (!values.prompt || !values.output) fail('generate requires --prompt and --output')
    const format = outputFormat(values.output, values.format, values['remove-background'])
    const model = modelFor(values.model, format)
    const aspectRatio = oneOf('aspect-ratio', values['aspect-ratio'], ASPECT_RATIOS)
    const settings = modelSettings(model, values.quality, values.resolution, values.reasoning)
    const gif = animation(format, model, values)
    const outputQuality = intArg('output-quality', values['output-quality'], 1, 100)
    const maxWidth = intArg('max-width', values['max-width'], 1, 16384)

    // GPT Image and Nano Banana 3 are asked for a transparent background themselves; Nano Banana 2.1
    // has no such setting, so its picture gets a plain backdrop for the background remover.
    const cutout = values['remove-background']
    const drawsTransparency = cutout && model !== 'nano-banana-2.1'
    let prompt = values.prompt
    if (drawsTransparency && !/transparent/i.test(prompt)) prompt = `${prompt}. ${TRANSPARENT_PROMPT_HINT}`
    else if (cutout && !drawsTransparency && !/background|backdrop/i.test(prompt))
      prompt = `${prompt}. ${BG_REMOVAL_PROMPT_HINT}`

    let result = await generateImage(
      prompt,
      aspectRatio,
      model,
      drawsTransparency ? { ...settings, background: 'transparent' } : settings,
      gif,
    )
    if (!result?.url) fail('No image was generated. Try rephrasing the prompt.')

    const cameCutOut =
      drawsTransparency && (await transparentShare(await download(result.url))) >= MIN_TRANSPARENT_SHARE
    if (drawsTransparency && !cameCutOut)
      console.error('The model returned a full picture instead of a cutout, so its background is removed separately.')
    if (cutout && !cameCutOut) {
      const removed = await removeBackgroundFromUrl(result.url)
      if (!removed?.url)
        fail(
          `The image was generated but background removal returned nothing. Retry only the removal:\n` +
            `  bun ${process.argv[1]} remove-background --image-url ${result.url} --output ${values.output}`,
        )
      result = removed
    }

    const saved = await saveImage(result.url, values.output, { format, quality: outputQuality, maxWidth })
    report('Image saved to', values.output, result.url, saved)
    return
  }

  if (command === 'edit') {
    const { values } = parseArgs({
      args: rest,
      options: {
        prompt: { type: 'string' },
        source: { type: 'string' },
        'image-url': { type: 'string' },
        output: { type: 'string' },
        model: { type: 'string' },
        quality: { type: 'string' },
        resolution: { type: 'string' },
        reasoning: { type: 'string' },
        frames: { type: 'string' },
        'frame-duration': { type: 'string' },
        'no-match-source-size': { type: 'boolean', default: false },
        format: { type: 'string' },
        'output-quality': { type: 'string' },
      },
    })
    if (!values.prompt || !values.output) fail('edit requires --prompt and --output')
    oneSource('edit', values.source, values['image-url'])
    const format = outputFormat(values.output, values.format)
    const model = modelFor(values.model, format)
    const settings = modelSettings(model, values.quality, values.resolution, values.reasoning)
    const gif = animation(format, model, values)
    const outputQuality = intArg('output-quality', values['output-quality'], 1, 100)

    const local = values.source ? await localImage(values.source) : undefined
    const edited = firstFile(
      await runModel(`${model}-edit`, {
        prompt: values.prompt,
        image_urls: [values['image-url'] ?? local!.dataUri],
        ...settings,
        ...gif,
        // Frames follow the source's shape; a URL source leaves the size to the model.
        ...(gif && local ? { image_size: gifFrameSize(local.width, local.height) } : {}),
      }),
    )
    if (!edited?.url) fail('No image was returned. Try rephrasing the edit instruction.')

    const matchSize =
      local && !gif && !values['no-match-source-size'] ? { width: local.width, height: local.height } : undefined
    const saved = await saveImage(edited.url, values.output, { format, quality: outputQuality, matchSize })
    report('Edited image saved to', values.output, edited.url, saved)
    return
  }

  if (command === 'remove-background') {
    const { values } = parseArgs({
      args: rest,
      options: {
        source: { type: 'string' },
        'image-url': { type: 'string' },
        output: { type: 'string' },
        format: { type: 'string' },
        'output-quality': { type: 'string' },
        'max-width': { type: 'string' },
        keep: { type: 'string' },
      },
    })
    if (!values.output) fail('remove-background requires --output')
    if (values.keep !== undefined && !values.keep.trim()) fail('--keep needs a description of what to keep')
    oneSource('remove-background', values.source, values['image-url'])
    const format = outputFormat(values.output, values.format, true)
    const outputQuality = intArg('output-quality', values['output-quality'], 1, 100)
    const maxWidth = intArg('max-width', values['max-width'], 1, 16384)

    const inputImage = values['image-url'] ?? (await localImage(values.source!)).dataUri
    const cutout = await removeBackgroundFromUrl(inputImage, values.keep)
    if (!cutout?.url) fail('Background removal failed: the API returned no image')

    const saved = await saveImage(cutout.url, values.output, { format, quality: outputQuality, maxWidth })
    report('Background removed →', values.output, cutout.url, saved)
    return
  }

  if (command === 'resume') {
    const { values } = parseArgs({
      args: rest,
      options: {
        model: { type: 'string' },
        'request-id': { type: 'string' },
        output: { type: 'string' },
        format: { type: 'string' },
        'output-quality': { type: 'string' },
      },
    })
    if (!values.model || !values['request-id'] || !values.output)
      fail('resume requires --model, --request-id and --output (all printed when the request was accepted)')
    const format = outputFormat(values.output, values.format)
    const outputQuality = intArg('output-quality', values['output-quality'], 1, 100)

    const image = firstFile(await resumeRequest(oneOf('model', values.model, RESUME_MODELS), values['request-id']))
    if (!image?.url) fail(`Request ${values['request-id']} finished without an image`)
    const saved = await saveImage(image.url, values.output, { format, quality: outputQuality })
    report('Image saved to', values.output, image.url, saved)
    return
  }

  fail(`Unknown command: ${command ?? '(none)'}. Use generate | edit | remove-background | resume`)
}

main().catch(exitOnError)

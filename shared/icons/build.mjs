import { mkdirSync } from 'node:fs'
import { generateFonts } from 'fantasticon'

/** Builds the shared icon font from the unified (filled, single-path) icons in `svg/`. */
const common = {
  inputDir: './svg',
  name: 'aipotluck-icons',
  fontTypes: ['woff2'],
  assetTypes: ['css', 'json'],
}

// The monorepo's build also wrote payload/'s copy; this repo has no payload/.
const targets = [
  {
    outputDir: '../../web/static/fonts/icons',
    fontsUrl: '/fonts/icons',
    pathOptions: {
      json: '../../web/src/lib/icons/icons.json',
      css: '../../web/src/lib/icons/icons.generated.css',
    },
  },
]

for (const target of targets) {
  mkdirSync(target.outputDir, { recursive: true })
  const results = await generateFonts({ ...common, ...target })
  console.log(`[${target.outputDir}] codepoints:`, results.codepoints)
  console.log(
    `[${target.outputDir}] writeResults:`,
    results.writeResults.map((r) => r.writePath),
  )
}

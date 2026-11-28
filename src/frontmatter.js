// Frontmatter helpers. A Nera page is `---\n<yaml>\n---\n<body>`; core splits
// it with the rule `splitFrontmatter` (@nera-static/plugin-utils/frontmatter)
// shares, and parses the YAML with `FRONTMATTER_OPTIONS`. The validator does the
// same, so a page it accepts is a page the build reads the same way.
import { FRONTMATTER_OPTIONS } from '@nera-static/plugin-utils/frontmatter'

// The file line the frontmatter YAML starts on: line 2, after the opening `---`.
// A YAML error's line within the block plus this, minus one, is its file line.
export const FRONTMATTER_START_LINE = 2

// Core's options without the `timestamp` tag: merge keys and repeated keys
// behave as in the build, but an unquoted date stays the text the author wrote,
// so `date-invalid` can still catch `2026-13-45`, which the tag would roll over
// into a real date.
export const PAGE_YAML_OPTIONS = Object.freeze({
    ...FRONTMATTER_OPTIONS,
    customTags: Object.freeze([]),
})

const FENCE = '---'

// The 1-based file line of a top-level frontmatter key (`layout:`), or null if
// the file has no fence or the key is absent. Used to anchor a finding at the
// offending line rather than the top of the file. Lines and fences are read as
// `splitFrontmatter` reads them: CRLF and a lone CR end a line, and only a line
// that is exactly `---` opens or closes the block.
export function frontmatterKeyLine(raw, key) {
    const lines = raw.split(/\r\n?|\n/)
    if (lines[0] !== FENCE) return null

    const keyRe = new RegExp(`^${key}\\s*:`)
    for (let i = 1; i < lines.length; i++) {
        if (lines[i] === FENCE) break
        if (keyRe.test(lines[i])) return i + 1
    }
    return null
}

// Human-readable formatting for `validateSite`, `validateOutput` and
// `checkExternalLinks` results, shared by this package's `nera-validate` bin
// and the `nera validate` / `nera check` subcommands so their output agrees.

const COLORS = {
    error: '\x1b[31m', // red
    warning: '\x1b[33m', // yellow
    reset: '\x1b[0m',
    dim: '\x1b[2m',
}

const useColor = () => process.stdout.isTTY && !process.env.NO_COLOR

const paint = (text, color) =>
    useColor() ? `${color}${text}${COLORS.reset}` : text

// The lines of a report's findings: each file once, its findings below it.
function findingLines(results) {
    const byFile = new Map()
    for (const r of results) {
        if (!byFile.has(r.file)) byFile.set(r.file, [])
        byFile.get(r.file).push(r)
    }

    const out = []
    for (const [file, items] of byFile) {
        out.push(paint(file, COLORS.dim))
        for (const r of items) {
            const loc = r.line != null ? `:${r.line}` : ''
            const label = paint(
                r.severity,
                r.severity === 'error' ? COLORS.error : COLORS.warning,
            )
            out.push(`  ${loc.padEnd(5)} ${label}  ${r.message}  ${paint(r.rule, COLORS.dim)}`)
        }
    }
    return out
}

// Render results grouped by file, with a summary line. Returns the full
// string (the caller prints it) so it stays testable.
export function formatResults(results) {
    if (results.length === 0) {
        return paint('✓ No problems found.', COLORS.dim)
    }

    const out = findingLines(results)
    const errors = results.filter((r) => r.severity === 'error').length
    const warnings = results.length - errors
    out.push('')
    out.push(`${errors} error(s), ${warnings} warning(s)`)
    return out.join('\n')
}

// The reminder every output check ends with: a clean run says nothing about the
// problems a parser cannot see, and the hints are not legal advice.
export const OUTPUT_NOTE =
    'Automated checks find only part of the accessibility problems (about a ' +
    'third of WCAG failures) — a clean run is not proof of compliance, and ' +
    'these hints are not legal advice.'

// `formatResults` for `validateOutput`: the same report, ending with OUTPUT_NOTE.
export function formatOutputResults(results) {
    return `${formatResults(results)}\n${paint(OUTPUT_NOTE, COLORS.dim)}`
}

// The sections of the external report, one per `status` of a finding.
const EXTERNAL_SECTIONS = [
    ['broken', 'Broken external links'],
    ['not-confirmed', 'Not confirmed: these links may work in a browser'],
]

// The report for `checkExternalLinks`, printed after the one of the output
// pass: broken links first, then the ones nobody could confirm. An empty list
// can also mean that nothing was requested (no external links, the rule off, an
// output folder that is not read), so it does not say that the links work.
export function formatExternalResults(results) {
    if (results.length === 0) {
        return paint('External links: nothing to report.', COLORS.dim)
    }

    const sections = EXTERNAL_SECTIONS.map(([status, title]) =>
        ({ title, found: results.filter((r) => r.status === status) }))
    const [broken, unconfirmed] = sections.map(({ found }) => found.length)
    return [
        ...sections.filter(({ found }) => found.length > 0)
            .flatMap(({ title, found }) => [title, ...findingLines(found), '']),
        `External links: ${broken} broken, ${unconfirmed} not confirmed`,
        paint('They never change the exit code.', COLORS.dim),
    ].join('\n')
}

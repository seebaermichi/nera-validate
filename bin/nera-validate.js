#!/usr/bin/env node
import {
    validateSite,
    validateOutput,
    checkExternalLinks,
    hasErrors,
    formatResults,
    formatOutputResults,
    formatExternalResults,
} from '../index.js'

// Validate the site in the current working directory. Exit 1 when there is any
// error (warnings alone do not fail, so it is safe as an advisory CI gate).
// `--output` checks the built output in public/ instead of the sources — the
// pass `nera check` runs; this bin has no verbs, so it is a flag here.
// `--external` adds a second report, the links to other sites: it is the only
// part that uses the network, and it never decides the exit code, not even when
// it fails. The explicit exit ends connection attempts that are still open.
const args = process.argv.slice(2)

async function printExternalLinks() {
    try {
        const results = await checkExternalLinks({ cwd: process.cwd() })
        console.log(`\n${formatExternalResults(results)}`)
    } catch (error) {
        console.error('\n❌ The external links could not be checked:', error.message)
    }
}

try {
    if (args.includes('--external') && !args.includes('--output')) {
        throw new Error('`--external` checks the links of the built site — add ' +
            '`--output`: nera-validate --output --external')
    }
    if (args.includes('--output')) {
        const results = validateOutput({ cwd: process.cwd() })
        console.log(formatOutputResults(results))
        if (args.includes('--external')) await printExternalLinks()
        process.exit(hasErrors(results) ? 1 : 0)
    }
    const results = validateSite({ cwd: process.cwd() })
    console.log(formatResults(results))
    process.exit(hasErrors(results) ? 1 : 0)
} catch (error) {
    console.error('❌', error.message)
    process.exit(1)
}

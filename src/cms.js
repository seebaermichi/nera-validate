import fs from 'node:fs'
import path from 'node:path'

import { toDate } from '@nera-static/plugin-utils/dates'
import { isInsideReal } from '@nera-static/plugin-utils/files'
import { textOr } from '@nera-static/plugin-utils/values'
import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, visit } from 'yaml'

// A site's optional `config/cms.yaml`: the editing schema Nera Pro, the hosted
// editor, reads (labels, help texts, declared types, default values, the entry
// keys of a list of objects, page types with a target folder). Nera itself
// ignores the file. This is the one reader of the format: Nera Pro's editor and
// the `cms-yaml-*` rules of `validateSite` both use it, so they agree on what
// counts. The format is documented at https://nera.js.org/docs/cms-yaml.html:
//
//     version: 1                     # optional, the only version so far
//     page_types:
//         pages/post.pug:            # a page type: the `layout` of its pages,
//                                    # or `folder:pages/news` without one
//             label: Blog post
//             folder: posts          # relative to pages/
//             fields:
//                 date: { label: Published on, type: date, help: … }
//                 is_post: { type: boolean, default: true }  # a new page's value
//                 facts:
//                     type: list_of_objects
//                     entries:
//                         value: { label: Value, help: … }
//
// It refines inference and never gates it, so nothing here throws: a missing
// file is `null`; a file that does not parse, or whose top level is no
// mapping, is `{ version: 1, page_types: null, warnings: [one] }`; anything
// else is read as far as it goes, and every key or value it cannot use is
// dropped and named in a warning `{ line, message }` (`line` 1-based, the
// offending key's line). Read-only: Nera Pro never writes this file.
//
// `version` is the format version the file was read as. A missing or empty
// `version:` means 1; any value but the plain scalar `1` (`2`, `"1"`, `1.0`, a
// list) is named in a warning and the file is still read as version 1, as far
// as it goes. Version 1 only grows backwards compatibly (new keys, new types);
// an incompatible change would be `version: 2`, read by a later reader.

// The fixed place of the file, relative to the site root: a renamed config
// folder (`folders.config`) does not move it.
export const CMS_FILE = 'config/cms.yaml'

// The types a field can declare.
export const CMS_FIELD_TYPES = ['string', 'boolean', 'date', 'number', 'list', 'list_of_objects']

// The one format version this reader knows, and what every result is read as.
const VERSION = 1

const PAGE_TYPE_KEYS = ['label', 'folder', 'fields']
const FIELD_KEYS = ['label', 'help', 'type', 'default', 'entries']
const ENTRY_KEYS = ['label', 'help']
const LIST_OF_OBJECTS = 'list_of_objects'
// Nera's own keys: `layout` picks the template, `lang` the language. The
// editor never shows them as fields, so a declaration of one is dropped.
const NERA_KEYS = ['layout', 'lang']

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
// A number JSON can carry: `.inf` and `.nan` are numbers in YAML only.
const isPlainScalar = (value) => ['string', 'boolean'].includes(typeof value) || Number.isFinite(value)
const isScalarList = (value) => Array.isArray(value) && value.every(isPlainScalar)

// Which default fits a declared type, and how a warning says so. A date is text
// here, quoted or not: the reader resolves no timestamps. `list_of_objects` is
// missing on purpose, it takes no default.
const DEFAULTS = {
    string: { fits: (value) => typeof value === 'string', expected: 'text' },
    boolean: { fits: (value) => typeof value === 'boolean', expected: 'true or false' },
    date: {
        fits: (value) => typeof value === 'string' && ISO_DATE.test(value) && toDate(value) !== null,
        expected: 'a date such as 2026-12-24',
    },
    number: { fits: (value) => Number.isFinite(value), expected: 'a number' },
    list: { fits: isScalarList, expected: 'a list of plain values such as [news, garden]' },
}
const UNTYPED_DEFAULT = {
    fits: (value) => isPlainScalar(value) || isScalarList(value),
    expected: 'a plain value or a list of plain values',
}

/**
 * Read a site's `config/cms.yaml`. `null` without the file, else
 * `{ version, page_types, warnings }`. `page_types` is `null` for a broken
 * file, else in declared order:
 *
 *     [{ page_type, label, folder,
 *        fields: [{ name, label, help, type, default, entries: [{ name, label, help }] | null }] }]
 *
 * Arrays, not maps, so the declared order survives JSON whatever the names
 * (an object puts a key like `2024` first). Every attribute the file does not
 * give is `null`. `default` is the value a new page starts with, a text, a
 * number, a boolean or a list of those; `false`, `0`, `''` and `[]` are
 * declared values, only `null` means none. Declared page types with no pages
 * are included: nothing here looks at `pages/`.
 *
 * @param {string} siteDir the site root, absolute
 * @returns {{ version: number, page_types: Array<object>|null,
 *     warnings: Array<{ line: number, message: string }> }|null}
 */
export function readCmsDeclaration(siteDir) {
    const file = path.join(siteDir, CMS_FILE)

    // The site is untrusted: a linked config folder could lead outside it, so
    // it is checked before the file in it is even looked for.
    if (!isInsideReal(siteDir, path.dirname(file))) return broken(1, 'the file lies outside the site and is not read')

    let stat
    try {
        stat = fs.lstatSync(file)
    } catch {
        return null
    }
    // So could the file itself. No link is followed, inside or out.
    if (stat.isSymbolicLink()) return broken(1, 'the file is a symbolic link and is not read')
    if (!stat.isFile()) return broken(1, 'the path is not a file and is not read')

    let text
    try {
        text = fs.readFileSync(file, 'utf8')
    } catch (error) {
        return broken(1, `the file cannot be read (${error.code ?? error.message})`)
    }

    const lineCounter = new LineCounter()
    const document = parseDocument(text, { lineCounter, prettyErrors: false })
    const reader = { document, lineOf: (node, fallback) => lineOf(lineCounter, node, fallback), warnings: [] }

    if (document.errors.length) {
        const [error] = document.errors
        const line = error.pos ? lineCounter.linePos(error.pos[0]).line : 1
        return broken(line, `the file does not parse as YAML and is ignored: ${parseProblem(error)}`)
    }

    warnUnknownAliases(reader)

    const contents = resolved(reader, document.contents)
    if (isEmpty(contents)) return { version: VERSION, page_types: [], warnings: [] }
    if (!isMap(contents)) return broken(reader.lineOf(contents, 1), 'expected a mapping with page_types at the top level, the file is ignored')

    let pageTypes = []
    for (const pair of contents.items) {
        const name = keyName(pair)
        const line = reader.lineOf(pair.key, 1)
        if (name === 'version') {
            readVersion(reader, pair.value, line)
        } else if (name === 'page_types') {
            pageTypes = readPageTypes(reader, pair.value, line)
        } else {
            warn(reader, line, `unknown key ${show(pair, name)}, ignored`)
        }
    }

    return { version: VERSION, page_types: pageTypes, warnings: reader.warnings }
}

// An alias counts only after its anchor. `yaml` reports an unknown one no
// sooner than a conversion to JS, which this reader never makes: the value
// would read as empty, like one left out on purpose. An alias as a key is not
// named here, since a key that is no plain name is a warning of its own.
function warnUnknownAliases(reader) {
    const anchors = new Set()
    visit(reader.document, {
        Alias(position, node) {
            if (position === 'key' || anchors.has(node.source)) return
            warn(reader, reader.lineOf(node, 1), `alias *${node.source}: no anchor &${node.source} above it, ignored`)
        },
        Value(_, node) {
            if (node.anchor) anchors.add(node.anchor)
        },
    })
}

// Accepts only the plain scalar `1` as written: `yaml` also reads `1.0`, `+1`,
// `01` and `0x1` as the number 1, so the source text decides, not the value.
// An empty `version:` is no declaration and passes silently. Anything else is
// named; the file is read as version 1 all the same, never ignored.
function readVersion(reader, node, line) {
    const target = resolved(reader, node)
    if (isEmpty(target)) return
    if (isScalar(target) && target.type === 'PLAIN' && target.source === String(VERSION) && target.value === VERSION) return

    const shown = shownValue(target)
    warn(reader, line, `version: expected ${VERSION}, got ${shown}, the file is read as version ${VERSION}`)
}

// A rejected version or default as written: text in quotes (`"1"`), any other
// scalar in its source text (`1.0`, not the 1 it means), a collection by its
// kind.
function shownValue(node) {
    if (isSeq(node)) return 'a list'
    if (!isScalar(node)) return 'a mapping'
    return typeof node.value === 'string' ? JSON.stringify(node.value) : node.source
}

function readPageTypes(reader, node, line) {
    const map = resolved(reader, node)
    if (isEmpty(map)) return []
    if (!isMap(map)) {
        warn(reader, line, 'page_types: expected a mapping of page types, ignored')
        return []
    }

    const pageTypes = []
    for (const pair of map.items) {
        const pageType = keyName(pair)
        const keyLine = reader.lineOf(pair.key, line)
        if (pageType === null) {
            warn(reader, keyLine, `page type ${show(pair, pageType)}: expected a name such as pages/post.pug, ignored`)
            continue
        }

        const declaration = readPageType(reader, pageType, pair.value, keyLine)
        if (declaration) pageTypes.push(declaration)
    }
    return pageTypes
}

function readPageType(reader, pageType, node, line) {
    const where = `page type "${pageType}"`
    const declaration = { page_type: pageType, label: null, folder: null, fields: [] }
    const map = resolved(reader, node)
    if (isEmpty(map)) return declaration
    if (!isMap(map)) {
        warn(reader, line, `${where}: expected a mapping with label, folder and fields, ignored`)
        return null
    }

    for (const pair of map.items) {
        const key = keyName(pair)
        const keyLine = reader.lineOf(pair.key, line)
        const value = scalarValue(reader, pair.value)

        if (!PAGE_TYPE_KEYS.includes(key)) {
            warn(reader, keyLine, `${where}: unknown key ${show(pair, key)}, ignored`)
        } else if (key === 'label') {
            declaration.label = readText(reader, value, keyLine, `${where}: label`)
        } else if (key === 'folder') {
            declaration.folder = readFolder(reader, value, keyLine, `${where}: folder`)
        } else {
            declaration.fields = readFields(reader, pair.value, keyLine, where)
        }
    }
    return declaration
}

function readFields(reader, node, line, where) {
    const map = resolved(reader, node)
    if (isEmpty(map)) return []
    if (!isMap(map)) {
        warn(reader, line, `${where}: fields: expected a mapping of field names, ignored`)
        return []
    }

    const fields = []
    for (const pair of map.items) {
        const name = keyName(pair)
        const keyLine = reader.lineOf(pair.key, line)
        if (name === null) {
            warn(reader, keyLine, `${where}: field ${show(pair, name)}: expected a field name, ignored`)
            continue
        }
        if (NERA_KEYS.includes(name)) {
            warn(reader, keyLine, `${where}: field ${show(pair, name)} is set by Nera, not edited as a field, ignored`)
            continue
        }

        const field = readField(reader, pair.value, keyLine, `${where}, field "${name}"`)
        if (field) fields.push({ name, ...field })
    }
    return fields
}

function readField(reader, node, line, where) {
    const field = { label: null, help: null, type: null, default: null, entries: null }
    const map = resolved(reader, node)
    if (isEmpty(map)) return field
    if (!isMap(map)) {
        warn(reader, line, `${where}: expected a mapping such as { label: Title }, ignored`)
        return null
    }

    let entriesLine = null
    let defaultPair = null
    for (const pair of map.items) {
        const key = keyName(pair)
        const keyLine = reader.lineOf(pair.key, line)
        const value = scalarValue(reader, pair.value)

        if (!FIELD_KEYS.includes(key)) {
            warn(reader, keyLine, `${where}: unknown key ${show(pair, key)}, ignored`)
        } else if (key === 'label' || key === 'help') {
            field[key] = readText(reader, value, keyLine, `${where}: ${key}`)
        } else if (key === 'type') {
            field.type = readType(reader, value, keyLine, where)
        } else if (key === 'default') {
            defaultPair = pair
        } else {
            field.entries = readEntries(reader, pair.value, keyLine, where)
            entriesLine = keyLine
        }
    }

    // A declared type decides; without one the field may still be inferred
    // as a list of objects, so its entries are kept.
    if (field.entries !== null && field.type !== null && field.type !== LIST_OF_OBJECTS) {
        warn(reader, entriesLine, `${where}: entries only apply to type list_of_objects, not ${field.type}, ignored`)
        field.entries = null
    }
    // Read last: what fits depends on the type, which may stand below it.
    if (defaultPair) {
        field.default = readDefault(reader, defaultPair.value, field, reader.lineOf(defaultPair.key, line), where)
    }
    return field
}

// The value a new page starts with, `null` when none is given or it cannot be
// used. It is never converted: `"true"` is no boolean and `3` is no text. An
// unknown type was dropped before, so its default is read as one without a type.
function readDefault(reader, node, field, line, where) {
    const target = resolved(reader, node)
    if (isEmpty(target)) return null

    if (field.type === LIST_OF_OBJECTS || field.entries !== null) {
        warn(reader, line, `${where}: a list of objects takes no default, ignored`)
        return null
    }

    const value = isSeq(target) ? target.items.map((item) => scalarValue(reader, item)) : scalarValue(reader, target)
    const { fits, expected } = field.type === null ? UNTYPED_DEFAULT : DEFAULTS[field.type]
    if (fits(value)) return value

    const ofType = field.type === null ? '' : ` for type ${field.type}`
    warn(reader, line, `${where}: default: expected ${expected}${ofType}, got ${shownValue(target)}, ignored`)
    return null
}

function readEntries(reader, node, line, where) {
    const map = resolved(reader, node)
    if (isEmpty(map)) return null
    if (!isMap(map)) {
        warn(reader, line, `${where}: entries: expected a mapping of entry keys, ignored`)
        return null
    }

    const entries = []
    for (const pair of map.items) {
        const name = keyName(pair)
        const keyLine = reader.lineOf(pair.key, line)
        const entryWhere = `${where}, entry "${name}"`
        if (name === null) {
            warn(reader, keyLine, `${where}: entry ${show(pair, name)}: expected a key name, ignored`)
            continue
        }

        const entry = { name, label: null, help: null }
        const entryMap = resolved(reader, pair.value)
        if (isEmpty(entryMap)) {
            entries.push(entry)
            continue
        }
        if (!isMap(entryMap)) {
            warn(reader, keyLine, `${entryWhere}: expected a mapping such as { label: Value }, ignored`)
            continue
        }

        for (const entryPair of entryMap.items) {
            const key = keyName(entryPair)
            const entryKeyLine = reader.lineOf(entryPair.key, keyLine)
            if (!ENTRY_KEYS.includes(key)) {
                warn(reader, entryKeyLine, `${entryWhere}: unknown key ${show(entryPair, key)}, ignored`)
                continue
            }
            entry[key] = readText(reader, scalarValue(reader, entryPair.value), entryKeyLine, `${entryWhere}: ${key}`)
        }
        entries.push(entry)
    }
    return entries
}

// A label or help text: non-blank text, trimmed. An empty value (`label:`)
// is no declaration and passes silently; anything else is named.
function readText(reader, value, line, where) {
    if (value === null) return null
    const text = textOr(value, null)
    if (text === null) warn(reader, line, `${where}: expected text, ignored`)
    return text
}

function readType(reader, value, line, where) {
    if (value === null) return null
    if (CMS_FIELD_TYPES.includes(value)) return value
    const shown = typeof value === 'string' ? JSON.stringify(value) : '(not a name)'
    warn(reader, line, `${where}: unknown type ${shown}, ignored (known: ${CMS_FIELD_TYPES.join(', ')})`)
    return null
}

// A folder under `pages/`, as "New page" offers it: `posts` or `blog/2026`,
// a trailing `/` dropped. Never absolute, never empty segments or a
// backslash — the declaration must not point outside `pages/` — and never a
// segment starting with `.` (`.`, `..`, `.drafts`): the build renders no page
// in a hidden folder.
function readFolder(reader, value, line, where) {
    if (value === null) return null
    const text = textOr(value, null)
    const folder = text?.replace(/\/+$/, '') ?? ''
    const valid = folder !== '' && !text.startsWith('/') && !folder.includes('\\')
        && folder.split('/').every((segment) => segment !== '' && !segment.startsWith('.'))
    if (valid) return folder

    const shown = text === null ? '' : `, got ${JSON.stringify(text)}`
    warn(reader, line, `${where}: expected a folder under pages/ such as posts${shown}, ignored`)
    return null
}

// The scalar value of a node (an alias followed), `null` for an empty one,
// or the node itself when it is a collection — which `readText` and friends
// then reject as no text.
function scalarValue(reader, node) {
    const target = resolved(reader, node)
    if (target === null || target === undefined) return null
    return isScalar(target) ? target.value : target
}

function resolved(reader, node) {
    return isAlias(node) ? node.resolve(reader.document) : node
}

function isEmpty(node) {
    return node === null || node === undefined || (isScalar(node) && node.value === null)
}

// A pair's key as a name: a non-blank string scalar, else `null`.
function keyName(pair) {
    return isScalar(pair.key) && typeof pair.key.value === 'string' && pair.key.value.trim() !== ''
        ? pair.key.value
        : null
}

// A key as a warning names it: the name or a number in quotes, else a
// placeholder (an empty key would read "null", a YAML 1.1 merge key a Symbol).
function show(pair, name) {
    if (name !== null) return JSON.stringify(name)
    const value = isScalar(pair.key) ? pair.key.value : null
    return ['string', 'number', 'boolean'].includes(typeof value) ? JSON.stringify(String(value)) : '(not a plain name)'
}

function lineOf(lineCounter, node, fallback) {
    return node?.range ? lineCounter.linePos(node.range[0]).line : fallback
}

function warn(reader, line, message) {
    reader.warnings.push({ line, message })
}

function broken(line, message) {
    return { version: VERSION, page_types: null, warnings: [{ line, message }] }
}

// The parser's message, one line. Its advice for a second document names a
// library call, which tells a site owner nothing.
function parseProblem(error) {
    if (error.code === 'MULTIPLE_DOCS') return 'it holds more than one document (a second ---)'
    return String(error.message).split('\n')[0]
}

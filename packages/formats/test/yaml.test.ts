import { describe, expect, it } from 'vitest'
import { patchFile } from '../src/index.ts'
import { parseYaml, serializeYaml } from '../src/yaml.ts'

const rails = `en:
  # greeting shown on the dashboard
  hello: "Hello %{name}"
  inbox:
    one: "%{count} message"
    other: "%{count} messages"
  nested:
    title: Title
`

describe('yaml', () => {
  it('parses rails files', () => {
    const { entries, options } = parseYaml(rails, { locale: 'en' })
    expect(options).toEqual({ rootLocaleKey: true, interpolation: 'rails' })
    expect(entries).toEqual([
      { key: 'hello', value: 'Hello {name}', isPlural: false },
      { key: 'inbox', value: '{count, plural, one {# message} other {# messages}}', isPlural: true },
      { key: 'nested.title', value: 'Title', isPlural: false },
    ])
  })

  it('round-trips with comments', () => {
    const { entries } = parseYaml(rails, { locale: 'en' })
    expect(serializeYaml(entries, { locale: 'en', template: rails })).toBe(rails)
  })

  it('exports a target locale from the source template', () => {
    const out = serializeYaml(
      [
        { key: 'hello', value: 'Hallo {name}', isPlural: false },
        { key: 'inbox', value: '{count, plural, one {# Nachricht} other {# Nachrichten}}', isPlural: true },
        { key: 'extra.key', value: 'Neu', isPlural: false },
      ],
      { locale: 'de', template: rails },
    )
    expect(out).toBe(`de:
  # greeting shown on the dashboard
  hello: "Hallo %{name}"
  inbox:
    one: "%{count} Nachricht"
    other: "%{count} Nachrichten"
  extra:
    key: Neu
`)
  })
})

describe('yaml apostrophes', () => {
  const template = `it:
  footer:
    mail_contact_html: "P.S.: Vuole darci un feedback? Ci contatti all'indirizzo <a href='mailto:info.parin@spo.ch'>info.parin@spo.ch</a>"
    misc:
      faq: Domande frequenti
`
  const railsCtx = { locale: 'it', options: { interpolation: 'rails' as const, rootLocaleKey: true } }

  it('round-trips a quoted attribute unchanged', () => {
    const { entries } = parseYaml(template, railsCtx)
    expect(serializeYaml(entries, { ...railsCtx, template })).toBe(template)
  })

  it('keeps it when another entry is edited', () => {
    const { entries } = parseYaml(template, railsCtx)
    const edited = entries.map((e) => (e.key === 'footer.misc.faq' ? { ...e, value: 'FAQ' } : e))
    expect(serializeYaml(edited, { ...railsCtx, template })).toBe(
      template.replace('Domande frequenti', 'FAQ'),
    )
  })
})

describe('yaml lists', () => {
  const template = ['de:', '  intro: plain', '  list:', '    - one', '    - two', ''].join('\n')

  it('keeps lists when nothing changed', () => {
    const { entries } = parseYaml(template, { locale: 'de' })
    expect(entries.map((e) => e.key)).toEqual(['intro', 'list.0', 'list.1'])
    expect(serializeYaml(entries, { locale: 'de', template })).toBe(template)
  })

  it('edits a list item in place', () => {
    const { entries } = parseYaml(template, { locale: 'de' })
    const edited = entries.map((e) => (e.key === 'list.1' ? { ...e, value: 'zwei' } : e))
    expect(serializeYaml(edited, { locale: 'de', template })).toBe(template.replace('two', 'zwei'))
  })
})

describe('patchFile on yaml', () => {
  const template = [
    '# top',
    'de:',
    '  intro: >-',
    '    A long folded',
    '    text.',
    '  list:',
    '    - one',
    '    - two',
    '  other: x',
    '',
  ].join('\n')

  it('changes only the edited scalars', () => {
    const out = patchFile(
      'yaml',
      template,
      (e) => (e.key === 'list.1' ? 'zwei' : e.key === 'intro' ? 'Neu' : undefined),
      { locale: 'de', isSource: true },
    )
    expect(out).toBe(template.replace('>-\n    A long folded\n    text.\n', 'Neu\n').replace('two', 'zwei'))
  })
})

describe('serializeYaml with a template', () => {
  const template = [
    'de:',
    '  # note',
    '  a: >-',
    '    folded',
    '    text',
    '  b: gone',
    '  c: keep',
    '',
  ].join('\n')

  it('drops missing keys and keeps the rest byte-for-byte', () => {
    const { entries } = parseYaml(template, { locale: 'de' })
    const out = serializeYaml(
      entries.filter((e) => e.key !== 'b'),
      { locale: 'de', template },
    )
    expect(out).toBe(template.replace('  b: gone\n', ''))
  })
})

describe("serializeYaml with the locale's own file as template", () => {
  const own = [
    'fr:',
    '  nav:',
    '    home: Accueil',
    '  a: >-',
    '    Un long texte',
    '    plié.',
    '  count:',
    '    one: 1 chapitre',
    '    other: "%{count} chapitres"',
    '',
  ].join('\n')

  it('keeps unknown keys, folding and plural categories, appends new keys', () => {
    const { entries } = parseYaml(own, { locale: 'fr' })
    const edited = entries
      .filter((e) => e.key !== 'nav.home')
      .map((e) => (e.key === 'count' ? { ...e, value: '{count, plural, one {1 page} other {# pages}}' } : e))
    edited.push({ key: 'b.c', value: 'Neuf', isPlural: false })
    const out = serializeYaml(edited, { locale: 'fr', template: own, keepUnknown: true })
    expect(out).toBe(
      own.replace('1 chapitre', '1 page').replace('%{count} chapitres', '%{count} pages') +
        '  b:\n    c: Neuf\n',
    )
  })
})

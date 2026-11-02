import { describe, expect, it } from 'vitest'
import { parse } from '@formatjs/icu-messageformat-parser'
import {
  buildPluralIcu,
  icuArguments,
  icuToText,
  parsePluralIcu,
  pluralBranchFor,
  textToIcu,
  validateIcu,
} from '../src/icu.ts'
import { pluralIndexCategories } from '../src/plural-forms.ts'
import { samePluralForms, structureIssue } from '../src/icu.ts'

describe('structureIssue', () => {
  const plural = '{count, plural, one {# item} other {# items}}'

  it('judges source text by the repo plural forms, not the locale', () => {
    // French wants "many" too, but a repo text without it is still editable
    expect(
      structureIssue(plural, '{count, plural, one {# thing} other {# things}}', 'fr', 'source'),
    ).toBeNull()
    expect(structureIssue(plural, '{count, plural, one {# thing} other {# things}}', 'fr')).toEqual({
      kind: 'pluralForms',
      missing: ['many'],
    })
    expect(structureIssue(plural, '{count, plural, other {# things}}', 'en', 'source')).toEqual({
      kind: 'pluralForms',
      missing: ['one'],
    })
  })

  it('does not let source text become or stop being a plural', () => {
    expect(structureIssue('{count} items', plural, 'en', 'source')).toEqual({ kind: 'plural' })
    expect(structureIssue(plural, '{count} items', 'en', 'source')).toEqual({ kind: 'plural' })
    expect(structureIssue('{count} items', plural, 'en')).toBeNull()
  })
})

describe('icu', () => {
  it.each([
    'Hello {{name}}!',
    "don't {{x}} it's",
    'literal { brace } and {{x}}',
    "quote before brace '{",
    "two quotes '' then {",
    "click <a href='mailto:me@example.ch'>me@example.ch</a>",
    "l'adresse <a href='mailto:me@example.ch'>écrivez-nous</a>",
  ])('round-trips i18next text %s', (text) => {
    const icu = textToIcu(text, 'i18next')
    expect(validateIcu(icu)).toBeNull()
    expect(icuToText(icu, 'i18next')).toBe(text)
  })

  it.each([
    "P.S.: Vuole darci un feedback? Ci contatti all'indirizzo <a href='mailto:info.parin@spo.ch'>info.parin@spo.ch</a>",
    "PS: Would you like to give us feedback? Contact us at <a href='mailto:info.parin@spo.ch'>info.parin@spo.ch</a>",
    "PS : Vous souhaitez nous faire part d'un retour ? Contactez-nous à l'adresse <a href='mailto:info.parin@spo.ch'>info.parin@spo.ch</a>",
  ])('keeps apostrophes in rails text %s', (text) => {
    expect(icuToText(textToIcu(text, 'rails'), 'rails')).toBe(text)
  })

  it.each([
    "click <a href='%{url}' class='link'>here</a>",
    "l'<a href='%{url}'>adresse</a>",
    "PS : à l'adresse <a href='%{url}'>écrivez-nous</a>",
  ])('keeps placeholders inside quotes in rails text %s', (text) => {
    const icu = textToIcu(text, 'rails')
    expect(icuArguments(icu)).toEqual(text.includes('%{url}') ? ['url'] : [])
    expect(icuToText(icu, 'rails')).toBe(text)
  })

  it.each(["it's <a href='x'>it's</a>", "ends with a quote'", "%{count} vote'"])(
    'keeps apostrophes in a plural branch %s',
    (text) => {
      const icu = textToIcu(text, 'rails', true)
      expect(validateIcu(`{count, plural, other {${icu}}}`)).toBeNull()
      expect(icuToText(icu, 'rails', true)).toBe(text)
    },
  )

  it('converts rails placeholders', () => {
    expect(textToIcu('Hi %{name}', 'rails')).toBe('Hi {name}')
    expect(icuToText('Hi {name}', 'rails')).toBe('Hi %{name}')
  })

  it('maps count to pound inside plurals', () => {
    const branch = textToIcu('{{count}} items #1', 'i18next', true)
    expect(branch).toBe("# items '#'1")
    expect(icuToText(branch, 'i18next', true)).toBe('{{count}} items #1')
  })

  it('builds and parses plural messages', () => {
    const icu = buildPluralIcu({ other: '# items', one: 'one item', '=0': 'none' })
    expect(icu).toBe('{count, plural, =0 {none} one {one item} other {# items}}')
    expect(parse(icu)).toHaveLength(1)
    expect(parsePluralIcu(icu)).toEqual({
      variable: 'count',
      branches: { '=0': 'none', one: 'one item', other: '# items' },
    })
    expect(parsePluralIcu('Hello {name}')).toBeNull()
  })

  it('lists arguments', () => {
    expect(icuArguments('{n, plural, one {{name} has #} other {{name} and {other}}}')).toEqual([
      'n',
      'name',
      'other',
    ])
  })

  it('maps gettext plural indices to CLDR categories', () => {
    expect(pluralIndexCategories('en', 'nplurals=2; plural=(n != 1);')).toEqual(['one', 'other'])
    expect(
      pluralIndexCategories(
        'ru',
        'nplurals=3; plural=(n%10==1 && n%100!=11 ? 0 : n%10>=2 && n%10<=4 && (n%100<10 || n%100>=20) ? 1 : 2);',
      ),
    ).toEqual(['one', 'few', 'many'])
    expect(pluralIndexCategories('ja', 'nplurals=1; plural=0;')).toEqual(['other'])
  })
})

describe('samePluralForms', () => {
  it('ignores a many that copies other', () => {
    const a = '{count, plural, one {# Kapitel} other {# Kapitel}}'
    const b = '{count, plural, one {# Kapitel} many {# Kapitel} other {# Kapitel}}'
    expect(samePluralForms(a, b, 'it')).toBe(true)
    expect(samePluralForms(a, b.replace('many {# Kapitel}', 'many {# Kapitels}'), 'it')).toBe(false)
  })

  it('tells apart different wording and non-plural text', () => {
    expect(
      samePluralForms('{count, plural, one {a} other {b}}', '{count, plural, one {a} other {c}}', 'it'),
    ).toBe(false)
    expect(samePluralForms('plain', 'plain', 'it')).toBe(false)
  })

  it('reads a blank form as other', () => {
    const blank = '{count, plural, one {Uno} many {} other {Molti}}'
    const copied = '{count, plural, one {Uno} many {Molti} other {Molti}}'
    expect(samePluralForms(blank, copied, 'it')).toBe(true)
    expect(pluralBranchFor(parsePluralIcu(blank)!, 'many')).toBe('Molti')
  })
})

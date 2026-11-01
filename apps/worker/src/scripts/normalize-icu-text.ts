/**
 * One-off: repair values the importer used to store with unescaped apostrophes. ICU reads `'` in
 * front of `{`, `}`, `<` or `>` as the start of quoted text, so the export dropped it (`href='mailto:…'>`
 * came back as `href='mailto:…>`).
 *
 * The current importer produces the right value from the file, so each repository-tracked value that
 * is still what the last pull stored (`value` = `repo_value`) is replaced by what the last file
 * snapshot parses to. Values edited in wortwerk since are left alone and counted.
 *
 * Dry run by default, pass `--apply` to write:
 *
 *   node apps/worker/src/scripts/normalize-icu-text.ts [--apply]
 */
import { and, eq, isNotNull } from 'drizzle-orm'
import { keyIdentity } from '@wortwerk/core'
import { getDb, schema } from '@wortwerk/db'
import { parseFile, type FileFormat } from '@wortwerk/formats'

const apply = process.argv.includes('--apply')
const db = getDb()

const files = await db
  .select({
    id: schema.projectFile.id,
    tenantId: schema.projectFile.tenantId,
    projectSlug: schema.project.slug,
    path: schema.projectFile.path,
    format: schema.projectFile.format,
    options: schema.projectFile.options,
    sourceLocale: schema.project.sourceLocale,
  })
  .from(schema.projectFile)
  .innerJoin(schema.project, eq(schema.project.id, schema.projectFile.projectId))
  .orderBy(schema.projectFile.id)

let changed = 0
let edited = 0

for (const file of files) {
  // gettext has no ICU text, nothing can be out of shape there
  if (file.format === 'po') continue
  const snapshots = await db
    .select({ locale: schema.projectFileSnapshot.locale, content: schema.projectFileSnapshot.content })
    .from(schema.projectFileSnapshot)
    .where(eq(schema.projectFileSnapshot.fileId, file.id))

  for (const snapshot of snapshots) {
    let values: Map<string, string>
    try {
      const parsed = parseFile(file.format as FileFormat, snapshot.content, {
        locale: snapshot.locale,
        isSource: snapshot.locale === file.sourceLocale,
        options: file.options as never,
      })
      // an ICU file is stored as it is, nothing can be quoted away there
      if ((parsed.options.interpolation ?? 'icu') === 'icu') continue
      values = new Map(parsed.entries.map((e) => [keyIdentity(e.context, e.key), e.value]))
    } catch {
      console.warn(`skipped ${file.path} (${snapshot.locale}): the snapshot no longer parses`)
      continue
    }

    const rows = await db
      .select({
        id: schema.translation.id,
        name: schema.translationKey.name,
        context: schema.translationKey.context,
        value: schema.translation.value,
        repoValue: schema.translation.repoValue,
      })
      .from(schema.translation)
      .innerJoin(schema.translationKey, eq(schema.translationKey.id, schema.translation.keyId))
      .where(
        and(
          eq(schema.translation.tenantId, file.tenantId),
          eq(schema.translationKey.fileId, file.id),
          eq(schema.translation.locale, snapshot.locale),
          isNotNull(schema.translation.repoValue),
        ),
      )

    let repaired = 0
    for (const row of rows) {
      const wanted = values.get(keyIdentity(row.context, row.name))
      if (wanted === undefined || (row.value === wanted && row.repoValue === wanted)) continue
      if (row.value !== row.repoValue) {
        edited++
        continue
      }
      repaired++
      console.log(`  ${snapshot.locale} ${row.name}`)
      if (apply)
        await db
          .update(schema.translation)
          .set({ value: wanted, repoValue: wanted, updatedAt: new Date() })
          .where(eq(schema.translation.id, row.id))
    }
    if (repaired) {
      changed += repaired
      console.log(
        `${file.projectSlug} ${file.path} (${snapshot.locale}): ${repaired} of ${rows.length} values`,
      )
    }
  }
}

console.log(`\n${changed} values ${apply ? 'repaired' : 'would be repaired'}`)
if (edited) console.log(`${edited} edited in wortwerk since the last pull were left alone`)
if (!apply && changed) console.log('run again with --apply to write them')

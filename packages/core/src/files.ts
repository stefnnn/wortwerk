import { and, asc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import { schema } from '@wortwerk/db'
import {
  parseFile,
  patchFile,
  samePluralForms,
  serializeFile,
  structureIssue,
  type Entry,
  type FileFormat,
} from '@wortwerk/formats'
import { chunks, type Ctx } from './context.ts'
import { assertKeyCapacity } from './limits.ts'
import { addLocale, filePathFor, getFile, getProject } from './projects.ts'
import { flagDependentsForReview, resolveConflicts, type TranslationStatus } from './translations.ts'

const { translationKey, translation, translationRevision, projectFile, projectFileSnapshot, sourceConflict } =
  schema

const identity = (context: string | undefined, name: string) => `${context ?? ''}\u0004${name}`

export type ImportResult = {
  keysAdded: number
  keysRestored: number
  keysObsoleted: number
  translationsChanged: number
  translationsUnchanged: number
  skipped: number
  conflicts: number
}

export async function importFileContent(
  ctx: Ctx,
  input: {
    projectId: string
    fileId: string
    locale: string
    content: string
    overwrite?: boolean
    source?: 'import' | 'git'
    status?: TranslationStatus
    // git target files: merge three-way instead of only filling gaps
    merge?: boolean
  },
): Promise<ImportResult> {
  const project = await getProject(ctx, { id: input.projectId })
  const file = await getFile(ctx, input.fileId)
  const isSource = input.locale === project.sourceLocale
  // text from git is merged three-way against the value last seen in the repo, so edits made in
  // wortwerk survive pulls that did not touch them. When both sides changed, the repo wins for
  // source text and wortwerk wins for translations
  const threeWay = input.source === 'git' && (isSource || !!input.merge)
  const parsed = parseFile(file.format as FileFormat, input.content, {
    locale: input.locale,
    isSource,
    options: file.options as never,
  })

  return ctx.db.transaction(async (tx) => {
    const tctx = { ...ctx, db: tx }
    await addLocale(tctx, project.id, input.locale)
    if (!Object.keys(file.options).length && isSource) {
      await tx.update(projectFile).set({ options: parsed.options }).where(eq(projectFile.id, file.id))
    }
    await tx
      .insert(projectFileSnapshot)
      .values({ tenantId: ctx.tenantId, fileId: file.id, locale: input.locale, content: input.content })
      .onConflictDoUpdate({
        target: [projectFileSnapshot.fileId, projectFileSnapshot.locale],
        set: { content: input.content, updatedAt: new Date() },
      })

    const result: ImportResult = {
      keysAdded: 0,
      keysRestored: 0,
      keysObsoleted: 0,
      translationsChanged: 0,
      translationsUnchanged: 0,
      skipped: 0,
      conflicts: 0,
    }

    const keys = await tx
      .select()
      .from(translationKey)
      .where(and(eq(translationKey.tenantId, ctx.tenantId), eq(translationKey.fileId, file.id)))
    const keyById = new Map(keys.map((k) => [identity(k.context, k.name), k]))

    if (isSource) {
      const fresh = parsed.entries.filter((e) => !keyById.has(identity(e.context, e.key)))
      const restored = keys.filter(
        (k) =>
          k.obsoleteAt &&
          parsed.entries.some((e) => identity(e.context, e.key) === identity(k.context, k.name)),
      )
      await assertKeyCapacity(tctx, fresh.length + restored.length)

      for (const batch of chunks(fresh)) {
        const inserted = await tx
          .insert(translationKey)
          .values(
            batch.map((e) => ({
              tenantId: ctx.tenantId,
              projectId: project.id,
              fileId: file.id,
              name: e.key,
              context: e.context ?? '',
              description: e.description ?? '',
              isPlural: e.isPlural,
            })),
          )
          .returning()
        for (const k of inserted) keyById.set(identity(k.context, k.name), k)
      }
      result.keysAdded = fresh.length
      result.keysRestored = restored.length

      const present = new Set(parsed.entries.map((e) => identity(e.context, e.key)))
      const gone = keys
        .filter((k) => !k.obsoleteAt && !present.has(identity(k.context, k.name)))
        .map((k) => k.id)
      for (const batch of chunks(gone)) {
        await tx
          .update(translationKey)
          .set({ obsoleteAt: new Date() })
          .where(inArray(translationKey.id, batch))
        if (!threeWay) continue
        const pending = await tx
          .select({ keyId: translation.keyId, value: translation.value, repoValue: translation.repoValue })
          .from(translation)
          .where(
            and(
              inArray(translation.keyId, batch),
              eq(translation.locale, input.locale),
              isNotNull(translation.repoValue),
              ne(translation.value, sql`${translation.repoValue}`),
            ),
          )
        if (pending.length) {
          await tx.insert(sourceConflict).values(
            pending.map((p) => ({
              tenantId: ctx.tenantId,
              keyId: p.keyId,
              locale: input.locale,
              mine: p.value,
              base: p.repoValue,
              theirs: null,
            })),
          )
          result.conflicts += pending.length
        }
      }
      result.keysObsoleted = gone.length

      const rows = parsed.entries.map((e, position) => {
        const k = keyById.get(identity(e.context, e.key))!
        return { id: k.id, position, isPlural: e.isPlural, description: e.description ?? k.description }
      })
      for (const batch of chunks(rows, 500)) {
        const values = sql.join(
          batch.map((r) => sql`(${r.id}, ${r.position}::int, ${r.isPlural}::boolean, ${r.description})`),
          sql`, `,
        )
        await tx.execute(sql`
          update ${translationKey} set
            position = v.position, is_plural = v.is_plural, description = v.description,
            obsolete_at = null, updated_at = now()
          from (values ${values}) as v(id, position, is_plural, description)
          where ${translationKey.id} = v.id
        `)
      }
    }

    const writes: Array<{ keyId: string; value: string; status: TranslationStatus }> = []
    for (const entry of parsed.entries) {
      const k = keyById.get(identity(entry.context, entry.key))
      if (!k || (!isSource && k.obsoleteAt)) {
        result.skipped++
        continue
      }
      const status: TranslationStatus = isSource
        ? 'approved'
        : entry.needsReview
          ? 'needs_review'
          : (input.status ?? 'translated')
      writes.push({ keyId: k.id, value: entry.value, status })
    }

    const changedSourceKeys: string[] = []
    for (const batch of chunks(writes)) {
      const existing = await tx
        .select({
          keyId: translation.keyId,
          value: translation.value,
          status: translation.status,
          repoValue: translation.repoValue,
        })
        .from(translation)
        .where(
          and(
            inArray(
              translation.keyId,
              batch.map((w) => w.keyId),
            ),
            eq(translation.locale, input.locale),
          ),
        )
      const current = new Map(existing.map((t) => [t.keyId, t]))
      const sources =
        threeWay && !isSource
          ? new Map(
              (
                await tx
                  .select({ keyId: translation.keyId, value: translation.value })
                  .from(translation)
                  .where(
                    and(
                      inArray(
                        translation.keyId,
                        batch.map((w) => w.keyId),
                      ),
                      eq(translation.locale, project.sourceLocale),
                    ),
                  )
              ).map((t) => [t.keyId, t.value]),
            )
          : null
      const changed: typeof batch = []
      // three-way only: keys whose repo base moves without changing the value
      const rebased: typeof batch = []
      // the repo spells a plural differently (a `many` copied from `other`): its shape replaces ours
      const reshaped = new Set<string>()
      const conflicts: Array<{
        keyId: string
        locale: string
        mine: string
        base: string | null
        theirs: string
      }> = []

      for (const w of batch) {
        const t = current.get(w.keyId)
        if (threeWay && !isSource && t && !t.value && t.repoValue === w.value) {
          // cleared in wortwerk, unchanged in the repo: stays cleared
        } else if (!t || t.status === 'untranslated' || !t.value) {
          changed.push(w)
        } else if (!isSource && t.value !== w.value && samePluralForms(t.value, w.value, input.locale)) {
          rebased.push(w)
          reshaped.add(w.keyId)
        } else if (threeWay) {
          // source rows from before base tracking have no base; the repo wins for them, as it used to
          const base = t.repoValue ?? (isSource ? t.value : null)
          if (w.value === t.value) {
            if (t.repoValue !== w.value) rebased.push(w)
          } else if (w.value !== base) {
            const conflict = { keyId: w.keyId, locale: input.locale, base: t.repoValue }
            const source = sources?.get(w.keyId)
            if (isSource) {
              // the wording edited in wortwerk is kept on the conflict
              if (t.value !== base) conflicts.push({ ...conflict, mine: t.value, theirs: w.value })
              changed.push(w)
            } else if (t.value !== base || (source && structureIssue(source, w.value, input.locale))) {
              // wortwerk's translation stays and the next push restores it; the repo's is kept on the conflict
              conflicts.push({ ...conflict, mine: t.value, theirs: w.value })
            } else {
              changed.push(w)
            }
          }
          // otherwise only wortwerk changed it: keep the edit, the next push sends it
        } else if (t.value !== w.value && (isSource || input.overwrite)) {
          changed.push(w)
        }
      }
      result.translationsUnchanged += batch.length - changed.length
      result.translationsChanged += changed.length
      result.conflicts += conflicts.length

      if (rebased.length) {
        const reshapedIds = reshaped.size
          ? sql`(${sql.join(
              [...reshaped].map((id) => sql`${id}`),
              sql`, `,
            )})`
          : sql`(null)`
        const values = sql.join(
          rebased.map((w) => sql`(${w.keyId}, ${w.value})`),
          sql`, `,
        )
        await tx.execute(sql`
          update ${translation} set repo_value = v.value,
            value = case when v.key_id in ${reshapedIds} then v.value else ${translation.value} end
          from (values ${values}) as v(key_id, value)
          where ${translation.keyId} = v.key_id and ${translation.locale} = ${input.locale}
        `)
      }
      if (threeWay) {
        // a newer repo value supersedes conflicts that are still open for the key
        const superseded = [
          ...changed.filter((w) => current.get(w.keyId)?.value),
          ...rebased,
          ...conflicts,
        ].map((w) => w.keyId)
        await resolveConflicts(tx, ctx, superseded, input.locale, 'repo')
      }
      if (conflicts.length) {
        await tx.insert(sourceConflict).values(conflicts.map((c) => ({ tenantId: ctx.tenantId, ...c })))
      }
      if (!changed.length) continue
      if (isSource)
        changedSourceKeys.push(...changed.filter((w) => current.get(w.keyId)?.value).map((w) => w.keyId))

      const upserted = await tx
        .insert(translation)
        .values(
          changed.map((w) => ({
            tenantId: ctx.tenantId,
            keyId: w.keyId,
            locale: input.locale,
            value: w.value,
            status: w.status,
            repoValue: input.source === 'git' ? w.value : undefined,
            updatedById: ctx.userId,
          })),
        )
        .onConflictDoUpdate({
          target: [translation.keyId, translation.locale],
          set: {
            value: sql`excluded.value`,
            status: sql`excluded.status`,
            ...(input.source === 'git' ? { repoValue: sql`excluded.repo_value` } : {}),
            updatedById: sql`excluded.updated_by_id`,
            updatedAt: sql`now()`,
          },
        })
        .returning({ id: translation.id, value: translation.value, status: translation.status })
      await tx.insert(translationRevision).values(
        upserted.map((t) => ({
          tenantId: ctx.tenantId,
          translationId: t.id,
          value: t.value,
          status: t.status,
          source: input.source ?? 'import',
          userId: ctx.userId,
        })),
      )
    }

    // what the repo holds is recorded for every target value, merged or not, so that "db differs
    // from repo" stays answerable (export status)
    if (!isSource && input.source === 'git') {
      const seen = parsed.entries.flatMap((e) => {
        const k = keyById.get(identity(e.context, e.key))
        return k && !k.obsoleteAt ? [{ keyId: k.id, value: e.value }] : []
      })
      const seenIds = new Set(seen.map((w) => w.keyId))
      const absent = keys.filter((k) => !k.obsoleteAt && !seenIds.has(k.id)).map((k) => k.id)
      for (const batch of chunks(absent)) {
        await tx.execute(sql`
          update ${translation} set repo_value = null
          where ${inArray(translation.keyId, batch)} and ${translation.locale} = ${input.locale}
            and ${translation.repoValue} is not null
        `)
      }
      for (const batch of chunks(seen)) {
        const values = sql.join(
          batch.map((w) => sql`(${w.keyId}, ${w.value})`),
          sql`, `,
        )
        await tx.execute(sql`
          update ${translation} set repo_value = v.value
          from (values ${values}) as v(key_id, value)
          where ${translation.keyId} = v.key_id and ${translation.locale} = ${input.locale}
            and ${translation.repoValue} is distinct from v.value
        `)
      }
    }

    for (const batch of chunks(changedSourceKeys)) {
      await flagDependentsForReview(tx, ctx.tenantId, batch, project.sourceLocale)
    }
    return result
  })
}

export async function exportFileContent(ctx: Ctx, input: { fileId: string; locale: string }) {
  const file = await getFile(ctx, input.fileId)
  const project = await getProject(ctx, { id: file.projectId })
  const isSource = input.locale === project.sourceLocale

  const rows = await ctx.db
    .select({
      name: translationKey.name,
      context: translationKey.context,
      description: translationKey.description,
      isPlural: translationKey.isPlural,
      value: translation.value,
      locale: translation.locale,
    })
    .from(translationKey)
    .innerJoin(
      translation,
      and(
        eq(translation.keyId, translationKey.id),
        inArray(translation.locale, [...new Set([input.locale, project.sourceLocale])]),
        ne(translation.status, 'untranslated'),
      ),
    )
    .where(
      and(
        eq(translationKey.tenantId, ctx.tenantId),
        eq(translationKey.fileId, file.id),
        isNull(translationKey.obsoleteAt),
      ),
    )
    .orderBy(asc(translationKey.position))

  const sources = new Map(
    rows.filter((r) => r.locale === project.sourceLocale).map((r) => [identity(r.context, r.name), r.value]),
  )
  const entries: Entry[] = rows
    .filter((r) => r.locale === input.locale)
    .map((r) => ({
      key: r.name,
      context: r.context,
      value: r.value,
      isPlural: r.isPlural,
      description: r.description || undefined,
      source: sources.get(identity(r.context, r.name)),
    }))
    // an empty value is a gap, unless the source text is empty too
    .filter((e) => e.value !== '' || e.source === '')

  const snapshots = await ctx.db
    .select()
    .from(projectFileSnapshot)
    .where(
      and(
        eq(projectFileSnapshot.fileId, file.id),
        inArray(projectFileSnapshot.locale, [input.locale, project.sourceLocale]),
      ),
    )
  const sourceTemplate = snapshots.find((s) => s.locale === project.sourceLocale)?.content
  const ownTemplate = snapshots.find((s) => s.locale === input.locale)?.content
  // a locale that already has a file is patched in place (key order, comments, folding, headers and keys
  // wortwerk doesn't know stay); only a new locale takes its shape from the source
  const template = ownTemplate ?? sourceTemplate

  const content = serializeFile(file.format as FileFormat, entries, {
    locale: input.locale,
    isSource,
    template,
    keepUnknown: ownTemplate !== undefined && !isSource,
    options: file.options as never,
  })
  return { path: filePathFor(file.path, input.locale), content, count: entries.length }
}

/** Source text edited in wortwerk that differs from what the repo has (the next push sends it). */
export async function pendingSourceChanges(ctx: Ctx, projectId: string) {
  const project = await getProject(ctx, { id: projectId })
  return ctx.db
    .select({
      keyId: translationKey.id,
      fileId: translationKey.fileId,
      name: translationKey.name,
      context: translationKey.context,
      value: translation.value,
      repoValue: translation.repoValue,
    })
    .from(translation)
    .innerJoin(translationKey, eq(translationKey.id, translation.keyId))
    .where(
      and(
        eq(translationKey.tenantId, ctx.tenantId),
        eq(translationKey.projectId, project.id),
        isNull(translationKey.obsoleteAt),
        eq(translation.locale, project.sourceLocale),
        isNotNull(translation.repoValue),
        ne(translation.value, sql`${translation.repoValue}`),
      ),
    )
    .orderBy(asc(translationKey.position))
}

/** Writes pending source edits into the repo's version of a source file, touching nothing else. */
export async function patchSourceContent(
  ctx: Ctx,
  input: { fileId: string; content: string; values: ReadonlyMap<string, string> },
) {
  const file = await getFile(ctx, input.fileId)
  const project = await getProject(ctx, { id: file.projectId })
  return patchFile(
    file.format as FileFormat,
    input.content,
    (entry) => input.values.get(identity(entry.context, entry.key)),
    { locale: project.sourceLocale, isSource: true, options: file.options as never },
  )
}

export const keyIdentity = identity

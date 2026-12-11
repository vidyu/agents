import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import { Text } from '@earendil-works/pi-tui'
import * as fs from 'node:fs'
import * as path from 'node:path'

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: 'replace_all',
    label: 'Replace All',
    description:
      'Find and replace text across one or multiple files. Handles unicode natively without shell escaping issues. Returns a summary of changes made.',
    parameters: Type.Object({
      find: Type.String({ description: 'Text or regex pattern to find' }),
      replace: Type.String({
        description: 'Replacement text (supports unicode, e.g. \\u00a0 for non-breaking space)',
      }),
      files: Type.String({
        description: 'File path or glob pattern (e.g. "src/**/*.ts")',
      }),
      regex: Type.Optional(
        Type.Boolean({ description: 'Treat find as regex (default: false)', default: false }),
      ),
      dryRun: Type.Optional(
        Type.Boolean({
          description: 'Preview changes without applying (default: false)',
          default: false,
        }),
      ),
    }),

    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const { find, replace, files, regex = false, dryRun = false } = params

      // Resolve glob or single file
      const resolvedFiles = await resolveFiles(files, ctx.cwd)

      if (resolvedFiles.length === 0) {
        const fullPath = path.resolve(ctx.cwd, files)
        const isGlob = /[*?{]/.test(files)
        const hint = isGlob
          ? `No files matched glob: ${files}`
          : fs.existsSync(fullPath)
            ? `Path exists but is not a file: ${files}`
            : `File not found: ${files} (resolved to ${fullPath})`
        return {
          content: [{ type: 'text', text: hint }],
          details: { matchedFiles: 0 },
        }
      }

      // Process unicode escapes in replacement (e.g. \u00a0)
      const processedReplace = replace.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) =>
        String.fromCharCode(parseInt(hex, 16)),
      )

      // Also process unicode escapes in find when not regex
      const processedFind = regex
        ? find
        : find.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) =>
            String.fromCharCode(parseInt(hex, 16)),
          )

      const pattern = regex ? new RegExp(processedFind, 'g') : undefined

      interface FileResult {
        file: string
        count: number
        changes: Array<{ line: number; before: string; after: string }>
      }

      const results: FileResult[] = []

      for (const filePath of resolvedFiles) {
        const fullPath = path.resolve(ctx.cwd, filePath)
        let content: string
        try {
          content = fs.readFileSync(fullPath, 'utf-8')
        } catch {
          continue
        }

        // Skip binary files
        if (content.includes('\0')) continue

        let newContent: string
        let count: number

        if (pattern) {
          count = 0
          newContent = content.replace(pattern, (...args) => {
            count++
            let result = processedReplace
            for (let i = 1; i < args.length - 2; i++) {
              result = result.replace(`$${i}`, args[i] ?? '')
            }
            return result
          })
          // Reset lastIndex for reuse
          pattern.lastIndex = 0
        } else {
          count = 0
          newContent = content
          let idx = newContent.indexOf(processedFind)
          while (idx !== -1) {
            newContent =
              newContent.slice(0, idx) +
              processedReplace +
              newContent.slice(idx + processedFind.length)
            count++
            idx = newContent.indexOf(processedFind, idx + processedReplace.length)
          }
        }

        if (count > 0) {
          // Collect before/after for each changed line
          const oldLines = content.split('\n')
          const newLines = newContent.split('\n')
          const changes: FileResult['changes'] = []

          const maxChanges = 20
          for (let i = 0; i < oldLines.length && changes.length < maxChanges; i++) {
            if (oldLines[i] !== newLines[i]) {
              changes.push({
                line: i + 1,
                before: oldLines[i].trimEnd(),
                after: newLines[i].trimEnd(),
              })
            }
          }

          if (!dryRun) {
            fs.writeFileSync(fullPath, newContent, 'utf-8')
          }

          results.push({ file: filePath, count, changes })
        }
      }

      const totalCount = results.reduce((sum, r) => sum + r.count, 0)
      const action = dryRun ? 'Would replace' : 'Replaced'

      let output = `${action} ${totalCount} occurrence(s) in ${results.length} file(s):\n\n`
      for (const r of results) {
        output += `--- ${r.file} (${r.count} replacement${r.count > 1 ? 's' : ''})\n`
        for (const c of r.changes) {
          output += `@@ L${c.line} @@\n`
          output += `- ${c.before}\n`
          output += `+ ${c.after}\n`
        }
        if (r.changes.length < r.count) {
          const remaining = r.count - r.changes.length
          output += `... ${remaining} more change${remaining > 1 ? 's' : ''} not shown\n`
        }
        output += '\n'
      }

      return {
        content: [{ type: 'text', text: output }],
        details: { totalReplacements: totalCount, filesChanged: results.length, dryRun },
      }
    },

    renderResult(result, _options, theme, _context) {
      const textContent = result.content.find((c: { type: string }) => c.type === 'text') as
        | { type: 'text'; text: string }
        | undefined
      if (!textContent) return new Text('', 0, 0)

      const lines = textContent.text.split('\n')
      const colored = lines
        .map((line) => {
          if (line.startsWith('--- ')) return theme.fg('muted', line)
          if (line.startsWith('@@ ')) return theme.fg('muted', line)
          if (line.startsWith('- ')) return theme.fg('toolDiffRemoved', line)
          if (line.startsWith('+ ')) return theme.fg('toolDiffAdded', line)
          if (line.startsWith('...')) return theme.fg('muted', line)
          return line
        })
        .join('\n')

      return new Text(`\n${colored}`, 0, 0)
    },
  })
}

async function resolveFiles(pattern: string, cwd: string): Promise<string[]> {
  // Check if it's a simple file path (no glob chars)
  if (!pattern.includes('*') && !pattern.includes('{') && !pattern.includes('?')) {
    const fullPath = path.resolve(cwd, pattern)
    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      return [pattern]
    }
    return []
  }

  // Use Node.js built-in glob (Node 22+)
  try {
    const { glob } = await import('node:fs/promises')
    const matches: string[] = []
    // @ts-ignore - glob available in Node 22+
    for await (const entry of glob(pattern, { cwd })) {
      const entryPath = path.resolve(cwd, entry as string)
      if (fs.statSync(entryPath).isFile()) {
        matches.push(entry as string)
      }
    }
    return matches
  } catch {
    // Fallback for older Node versions
    return simpleGlob(pattern, cwd)
  }
}

function simpleGlob(pattern: string, cwd: string): string[] {
  const results: string[] = []

  // Handle src/*.ts (single level)
  if (!pattern.includes('**/')) {
    const dir = path.dirname(pattern)
    const filePattern = path.basename(pattern)
    const ext = path.extname(filePattern)
    const prefix = path.basename(filePattern, ext)
    const fullDir = path.resolve(cwd, dir)

    if (!fs.existsSync(fullDir)) return []

    try {
      const entries = fs.readdirSync(fullDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isFile()) continue
        const matches =
          (prefix === '*' || entry.name.startsWith(prefix)) &&
          (ext === '' || entry.name.endsWith(ext))
        if (matches) {
          results.push(path.join(dir, entry.name))
        }
      }
    } catch {
      // ignore
    }
    return results
  }

  // Handle patterns like "src/**/*.ts"
  const parts = pattern.split('**/')
  if (parts.length !== 2) return []

  const baseDir = parts[0] || '.'
  const filePattern = parts[1]

  // Support nested patterns like "**/*.{ts,astro}"
  const ext = path.extname(filePattern)
  const baseName = path.basename(filePattern, ext)

  function walk(dir: string, relative: string) {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(path.resolve(cwd, dir), { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist')
        continue
      const rel = relative ? path.join(relative, entry.name) : entry.name

      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel)
      } else if (entry.isFile()) {
        const nameMatches =
          baseName === '*' ||
          entry.name === filePattern ||
          (baseName !== '*' && entry.name.startsWith(baseName))
        const extMatches = ext === '' || entry.name.endsWith(ext)
        if (nameMatches && extMatches) {
          results.push(baseDir === '.' ? rel : path.join(baseDir, rel))
        }
      }
    }
  }

  walk(baseDir, '')
  return results
}

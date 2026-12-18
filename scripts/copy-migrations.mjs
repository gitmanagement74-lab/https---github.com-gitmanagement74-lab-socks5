import { copyFile, mkdir, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const sourceDirectory = fileURLToPath(new URL('../server/migrations/', import.meta.url))
const destinationDirectory = fileURLToPath(new URL('../build/server/migrations/', import.meta.url))
const migrationFiles = (await readdir(sourceDirectory))
  .filter((file) => /^\d+_.+\.sql$/.test(file))

await mkdir(destinationDirectory, { recursive: true })
await Promise.all(migrationFiles.map((file) => (
  copyFile(new URL(`../server/migrations/${file}`, import.meta.url), new URL(`../build/server/migrations/${file}`, import.meta.url))
)))

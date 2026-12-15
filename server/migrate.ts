import { pool } from './db.js'
import { initializeDatabase } from './initialize.js'

try {
  await initializeDatabase()
  console.info('SQLite database is ready.')
} catch (error) {
  console.error('SQLite initialization failed:', error)
  process.exitCode = 1
} finally {
  await pool.end()
}

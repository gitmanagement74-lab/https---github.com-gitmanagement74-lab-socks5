import { app } from './app.js'
import { env } from './env.js'
import { pool } from './db.js'
import { initializeDatabase } from './initialize.js'
import { recoverInterruptedCampaignMessages, startCampaignDeliveryWorker } from './campaignDelivery.js'
import { restorePreviouslyConnectedTelegramAccounts } from './telegram.js'

try {
  await initializeDatabase()
  await restorePreviouslyConnectedTelegramAccounts()
  await recoverInterruptedCampaignMessages()
  await pool.query('SELECT 1')
  app.listen(env.PORT, env.HOST, () => {
    startCampaignDeliveryWorker()
    console.info(`TeleCRM API ready with SQLite at ${env.DATABASE_PATH}; listening on http://${env.HOST}:${env.PORT}`)
  })
} catch (error) {
  console.error('Could not initialize the SQLite database. Check DATABASE_PATH and bootstrap administrator settings.', error)
  await pool.end()
  process.exitCode = 1
}

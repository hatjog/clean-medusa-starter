// Własny katalog fixture: lokalny bus nie ma migracji ani wspólnego Redisa.
import eventBus from "@medusajs/event-bus-local"
export default { ...eventBus, runMigrations: async () => [], revertMigration: async () => [] }

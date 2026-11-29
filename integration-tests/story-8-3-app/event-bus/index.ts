// The installed local event bus has no models or migrations. Its default SDK
// migration fallback tries to mkdir inside shared node_modules. Reuse the real
// service/loaders and declare the empty migration set in the fixture instead.
import eventBus from "@medusajs/event-bus-local"
export default {
  ...eventBus,
  runMigrations: async () => [],
  revertMigration: async () => [],
}

// v1.17.0 Story 1.3 (AD-75, R-11/R-12): the instance-identity start guard runs
// first in `register()` — `medusa start` calls it before any loader and
// `medusa develop` reaches it through its forked `start` child.
import { enforceBootInstanceIdentity } from "./packages/api/src/lib/boot/instance-identity-guard"

export function register() {
  enforceBootInstanceIdentity()
}

// Uncomment this file to enable instrumentation and observability using OpenTelemetry
// Refer to the docs for installation instructions: https://docs.medusajs.com/learn/debugging-and-testing/instrumentation

// import { registerOtel } from "@medusajs/medusa"
// // If using an exporter other than Zipkin, require it here.
// import { ZipkinExporter } from "@opentelemetry/exporter-zipkin"

// // If using an exporter other than Zipkin, initialize it here.
// const exporter = new ZipkinExporter({
//   serviceName: 'my-medusa-project',
// })

// export function register() {
//   registerOtel({
//     serviceName: 'medusajs',
//     // pass exporter
//     exporter,
//     instrument: {
//       http: true,
//       workflows: true,
//       query: true
//     },
//   })
// }
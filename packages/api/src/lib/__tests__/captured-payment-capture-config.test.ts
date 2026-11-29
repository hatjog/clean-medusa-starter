/** ADR-270: permanent automatic card capture is part of the reversal contract. */
jest.mock("@mercurjs/core/with-mercur", () => ({ withMercur: (config: unknown) => config }))
jest.mock("../translation-ff-config", () => ({ buildTranslationModuleConfig: () => [] }))

it("ADR-270: GP card capture must remain automatic until the reversal contract and test are revised", () => {
  const config = require("../../../../../medusa-config")
  const payment = config.modules.find((module: { key: string }) => module.key === "payment")
  const card = payment.options.providers.find((provider: { resolve: string }) => provider.resolve.endsWith("/payment-stripe-multi-market"))
  expect(card).toBeDefined()
  expect(card.options.capture).toBe(true)
})

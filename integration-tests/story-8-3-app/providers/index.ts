import { AbstractPaymentProvider, ModuleProvider, Modules, PaymentSessionStatus, MathBN } from "@medusajs/framework/utils"

type IntentStatus = "requires_action" | "requires_capture" | "succeeded" | "canceled"

/** Test-only provider. State records actual calls made by the payment module. */
export const stripeReversalProbe = {
  intents: new Map<string, IntentStatus>(),
  cancel: [] as string[],
  refund: [] as Array<{ id: string; amount: number }>,
  delete: [] as string[],
  capture: [] as string[],
  failRefund: false,
  failCancel: false,
  failAfterAuthorization: false,
  sequence: 0,
  reset() {
    this.intents.clear()
    this.cancel.length = this.refund.length = this.delete.length = this.capture.length = 0
    this.failRefund = this.failCancel = this.failAfterAuthorization = false
    this.sequence = 0
  },
}

function statusOf(data: Record<string, unknown>) {
  return stripeReversalProbe.intents.get(String(data.id))
}

export class Story83StripeProvider extends AbstractPaymentProvider {
  static identifier = "story83"

  constructor(container: any, options: Record<string, unknown>) { super(container, options) }

  async initiatePayment(input: any): Promise<any> {
    const id = `pi_story83_${++stripeReversalProbe.sequence}`
    const state = input.data?.initial_status ?? "requires_action"
    stripeReversalProbe.intents.set(id, state)
    if (state === "succeeded") stripeReversalProbe.capture.push(id)
    return { id, data: { id }, status: PaymentSessionStatus.PENDING }
  }

  async authorizePayment({ data }: any): Promise<any> {
    const state = statusOf(data)
    return {
      data,
      status: state === "requires_action" ? PaymentSessionStatus.REQUIRES_MORE
        : state === "succeeded" ? PaymentSessionStatus.CAPTURED
          : PaymentSessionStatus.AUTHORIZED,
    }
  }

  async capturePayment({ data }: any): Promise<any> {
    stripeReversalProbe.capture.push(data.id)
    stripeReversalProbe.intents.set(data.id, "succeeded")
    return { data }
  }

  async cancelPayment({ data }: any): Promise<any> {
    stripeReversalProbe.cancel.push(data.id)
    if (stripeReversalProbe.failCancel || statusOf(data) === "succeeded") {
      throw new Error("Stripe cancel failed: succeeded PaymentIntent cannot be canceled")
    }
    stripeReversalProbe.intents.set(data.id, "canceled")
    return { data }
  }

  async refundPayment({ data, amount }: any): Promise<any> {
    stripeReversalProbe.refund.push({ id: data.id, amount: MathBN.convert(amount).toNumber() })
    if (stripeReversalProbe.failRefund) throw new Error("story83 provider refund failure")
    return { data }
  }

  async deletePayment({ data }: any): Promise<any> {
    // GP payment-stripe-multi-market intentionally tolerates succeeded intents.
    stripeReversalProbe.delete.push(data.id)
    if (statusOf(data) !== "succeeded") stripeReversalProbe.intents.set(data.id, "canceled")
    return { data }
  }

  async getPaymentStatus(input: any): Promise<any> {
    return { status: (await this.authorizePayment(input)).status }
  }
  async retrievePayment({ data }: any): Promise<any> { return { data } }
  async updatePayment({ data }: any): Promise<any> { return { data } }
  async getWebhookActionAndData(): Promise<any> { return { action: "not_supported" } }
}

export default ModuleProvider(Modules.PAYMENT, { services: [Story83StripeProvider] })

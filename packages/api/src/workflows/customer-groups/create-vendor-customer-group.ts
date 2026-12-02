import { randomUUID } from "node:crypto"
import type { Knex } from "knex"
import type { CustomerGroupDTO } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createStep, createWorkflow, StepResponse, WorkflowResponse } from "@medusajs/framework/workflows-sdk"
import { createCustomerGroupsWorkflow } from "@medusajs/core-flows"
import { runInWorkflowMarketContext, type WorkflowMarketScope } from "../../lib/workflow-market-context"

type LinkInput = { sellerId: string; marketId: string; group: CustomerGroupDTO }

const linkGroupStep = createStep("gp-link-seller-customer-group", async (input: LinkInput, { container }) => {
  const id = `gpscg_${randomUUID()}`
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
  return runInWorkflowMarketContext(input.marketId, "gp-link-seller-customer-group", async (scope) => {
    await db.raw(
    `INSERT INTO gp_seller_customer_group(id, seller_id, customer_group_id, market_id) VALUES (?, ?, ?, ?)`,
    [id, input.sellerId, input.group.id, input.marketId],
    )
    return new StepResponse(input.group, { id, scope })
  })
}, async (input: { id: string; scope: WorkflowMarketScope } | undefined, { container }) => {
  if (!input) return
  const db = container.resolve(ContainerRegistrationKeys.PG_CONNECTION) as Knex
  await runInWorkflowMarketContext(input.scope.market_id, "gp-unlink-seller-customer-group",
    () => db.raw("DELETE FROM gp_seller_customer_group WHERE id = ?", [input.id]), input.scope)
})

type Input = { sellerId: string; marketId: string; name: string; metadata?: Record<string, unknown>; created_by?: string }

// The core creation step compensates (deletes the group) if the link write fails.
export const createVendorCustomerGroupWorkflow = createWorkflow("gp-create-vendor-customer-group", (input: Input) => {
  const groups = createCustomerGroupsWorkflow.runAsStep({ input: { customersData: [{
    name: input.name, metadata: input.metadata, created_by: input.created_by,
  }] } })
  const group = linkGroupStep({ sellerId: input.sellerId, marketId: input.marketId, group: groups[0] })
  return new WorkflowResponse(group)
})

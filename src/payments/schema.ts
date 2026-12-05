import type { BetterAuthPluginDBSchema } from "better-auth";

export const gccPaymentsSchema = {
	gccPaymentOrder: {
		modelName: "gccPaymentOrder",
		fields: {
			userId: {
				type: "string",
				required: false,
				input: false,
				index: true,
				references: { model: "user", field: "id", onDelete: "set null" },
			},
			provider: { type: "string", required: true, input: false, index: true },
			orderReferenceId: { type: "string", required: true, unique: true, input: false },
			providerOrderId: { type: "string", required: false, input: false, index: true },
			providerCheckoutId: { type: "string", required: false, input: false },
			providerPaymentId: { type: "string", required: false, input: false, index: true },
			status: { type: "string", required: true, input: false, index: true },
			amountMinor: { type: "number", required: true, input: false },
			currency: { type: "string", required: true, input: false },
			paymentMethod: { type: "string", required: false, input: false },
			paymentBrand: { type: "string", required: false, input: false },
			paymentLast4: { type: "string", required: false, input: false },
			failureReason: { type: "string", required: false, input: false },
			expiresAt: { type: "date", required: false, input: false },
			authorisedAt: { type: "date", required: false, input: false },
			capturedAt: { type: "date", required: false, input: false },
			canceledAt: { type: "date", required: false, input: false },
			capturedAmountMinor: { type: "number", required: true, defaultValue: 0, input: false },
			refundedAmountMinor: { type: "number", required: true, defaultValue: 0, input: false },
			pendingRefundAmountMinor: {
				type: "number",
				required: true,
				defaultValue: 0,
				input: false,
				index: true,
			},
			voidedAmountMinor: { type: "number", required: true, defaultValue: 0, input: false },
			canceledAmountMinor: { type: "number", required: true, defaultValue: 0, input: false },
			refundable: { type: "boolean", required: false, input: false },
			partialRefundable: { type: "boolean", required: false, input: false },
			metadata: { type: "string", required: false, input: false },
			returnTokenHash: {
				type: "string",
				required: false,
				unique: true,
				input: false,
				returned: false,
			},
			redirectUrls: { type: "string", required: false, input: false, returned: false },
			/** Allowlisted support summary of the last provider snapshot. Never a raw provider object. */
			providerSummary: { type: "string", required: false, input: false, returned: false },
			/** The order's one provider checkout: request identity, create result and hook claim. */
			checkoutAttempt: { type: "string", required: false, input: false, returned: false },
			moneyCommands: { type: "string", required: false, input: false, returned: false },
			/**
			 * The money ledger: the latest known state of every provider operation, by native ID. The
			 * balance and status columns are derived from it and the money commands.
			 */
			appliedOperations: { type: "string", required: false, input: false, returned: false },
			callbacks: { type: "string", required: false, input: false, returned: false },
			/** When merchant callbacks are owed and due; null when none are. */
			callbacksDueAt: { type: "date", required: false, input: false, index: true },
			/** When the order next needs a provider re-read; null when nothing can change it. */
			nextReconcileAt: { type: "date", required: false, input: false, index: true },
			/** Consecutive sweeper re-reads that changed nothing or failed, for backoff. */
			reconcileAttempts: { type: "number", required: true, defaultValue: 0, input: false },
			version: { type: "number", required: true, defaultValue: 0, input: false },
			createdAt: { type: "date", required: true, input: false, index: true },
			updatedAt: { type: "date", required: true, input: false },
		},
	},
	gccPaymentWebhookEvent: {
		modelName: "gccPaymentWebhookEvent",
		fields: {
			provider: { type: "string", required: true, input: false },
			providerOrderId: { type: "string", required: false, input: false, index: true },
			providerOrderReferenceId: { type: "string", required: false, input: false },
			eventKind: { type: "string", required: true, input: false },
			eventType: { type: "string", required: true, input: false },
			dedupKey: { type: "string", required: true, unique: true, input: false },
			receivedAt: { type: "date", required: true, input: false, index: true },
			payload: { type: "string", required: false, input: false, returned: false },
			status: { type: "string", required: true, defaultValue: "received", input: false },
			attempts: { type: "number", required: true, defaultValue: 0, input: false },
			processingToken: { type: "string", required: false, input: false, returned: false },
			processingUntil: { type: "date", required: false, input: false },
			deliveryState: { type: "string", required: false, input: false, returned: false },
			processedAt: { type: "date", required: false, input: false },
			lastError: { type: "string", required: false, input: false },
		},
	},
} satisfies BetterAuthPluginDBSchema;

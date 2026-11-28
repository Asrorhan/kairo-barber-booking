import { prisma } from "../../config/db.js";

/** Finds or creates a customer from a Telegram user profile. */
export async function upsertTelegramCustomer(params: {
  barberId: string;
  telegramUserId: bigint;
  telegramUsername?: string;
  firstName?: string;
  lastName?: string;
  languageCode?: string;
}) {
  const { barberId, telegramUserId, telegramUsername, firstName, lastName, languageCode } = params;

  const displayName = [firstName, lastName].filter(Boolean).join(" ").trim() || telegramUsername || "Client";
  const normalizedLang =
    languageCode?.startsWith("ru") ? "ru" : languageCode?.startsWith("uz") ? "uz" : "en";

  return prisma.customer.upsert({
    where: {
      barberId_telegramUserId: {
        barberId,
        telegramUserId,
      },
    },
    update: {
      telegramUsername: telegramUsername ?? undefined,
    },
    create: {
      barberId,
      telegramUserId,
      telegramUsername,
      displayName,
      preferredLanguage: normalizedLang,
    },
  });
}

/** Creates or finds a walk-in / phone customer added manually by the barber. */
export async function createManualCustomer(params: {
  barberId: string;
  displayName: string;
  notes?: string;
}) {
  return prisma.customer.create({
    data: {
      barberId: params.barberId,
      displayName: params.displayName.trim(),
      notes: params.notes,
    },
  });
}
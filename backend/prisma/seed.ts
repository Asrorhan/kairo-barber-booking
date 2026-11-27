import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import bcrypt from "bcryptjs";

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

async function main() {
  const email = process.env.ADMIN_LOGIN_EMAIL || "admin@kairo.local";
  const password = process.env.ADMIN_LOGIN_PASSWORD || "ChangeMe123!";
  const adminTelegramId = BigInt(process.env.ADMIN_TELEGRAM_ID || "123456789");
  const passwordHash = await bcrypt.hash(password, 10);

  const barber = await prisma.barber.upsert({
    where: { email },
    update: {},
    create: {
      email,
      passwordHash,
      adminTelegramId,
      businessName: "Asrorjan Barber",
      timezone: "Europe/Riga",
      maxBookingDays: 7,
      minLeadMinutes: 20,
      addressHint: "Riga (exact location sent on request)",
      floorInfo: "Floor 3, Apt 12",
      doorCode: "#1234",
      doorCodeUnlockMinutes: 10,
      reminderMinutesBefore: 120,
      aiEnabled: true,
    },
  });

  // everyday working hours 10:00 - 22:00 
  for (let day = 0; day <= 6; day++) {
    await prisma.workingHour.upsert({
      where: { barberId_dayOfWeek: { barberId: barber.id, dayOfWeek: day } },
      update: {},
      create: {
        barberId: barber.id,
        dayOfWeek: day,
        startTime: "10:00",
        endTime: "22:00",
        isWorking: true,
      },
    });
  }

  const existingServices = await prisma.service.count({
    where: { barberId: barber.id },
  });

  if (existingServices === 0) {
    await prisma.service.createMany({
      data: [
        {
          barberId: barber.id,
          nameEn: "Haircut",
          nameRu: "Стрижка",
          nameUz: "Soch olish",
          durationMinutes: 40,
          price: 15.0,
          currency: "EUR",
          sortOrder: 1,
        },
        {
          barberId: barber.id,
          nameEn: "Beard Trimming",
          nameRu: "Оформление бороды",
          nameUz: "Soqol tekislash",
          durationMinutes: 20,
          price: 7.0,
          currency: "EUR",
          sortOrder: 2,
        },
        {
          barberId: barber.id,
          nameEn: "Haircut & Beard",
          nameRu: "Стрижка и борода",
          nameUz: "Soch va soqol",
          durationMinutes: 60,
          price: 22.0,
          currency: "EUR",
          sortOrder: 3,
        },
        {
          barberId: barber.id,
          nameEn: "Children's Haircut",
          nameRu: "Детская стрижка",
          nameUz: "Bolalar soch olish",
          durationMinutes: 30,
          price: 12.0,
          currency: "EUR",
          sortOrder: 4,
        },
      ],
    });
  }

  console.log("Seed succeded! Barber ID:", barber.id);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
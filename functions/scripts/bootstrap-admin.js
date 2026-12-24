const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");

async function main() {
  const projectId = process.env.FIREBASE_PROJECT_ID;
  const uid = process.argv[2];
  const confirmation = process.argv[3];
  if (
    !projectId
    || projectId === "demo-smartbite"
    || confirmation !== `--confirm-project=${projectId}`
    || !process.env.GOOGLE_APPLICATION_CREDENTIALS
    || process.env.FIREBASE_AUTH_EMULATOR_HOST
  ) {
    throw new Error(
      "Set FIREBASE_PROJECT_ID and GOOGLE_APPLICATION_CREDENTIALS, then pass --confirm-project=<project-id>.",
    );
  }
  if (typeof uid !== "string" || uid.length === 0) {
    throw new Error("Usage: npm run bootstrap:admin -- <auth-user-uid> --confirm-project=<project-id>");
  }

  initializeApp({ projectId });
  const auth = getAuth();
  const user = await auth.getUser(uid);
  if (user.customClaims?.role) {
    throw new Error("This user already has a role; first-admin bootstrap only applies to an unassigned account.");
  }
  await auth.setCustomUserClaims(uid, {
    ...(user.customClaims ?? {}),
    role: "admin",
  });
  console.log(`Granted the first admin role in ${projectId}. Refresh the user's ID token to load the claim.`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

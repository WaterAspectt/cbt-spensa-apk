
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getDatabase } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

export const ADMIN_USERNAME = "admin";
export const ADMIN_INTERNAL_EMAIL = "admin@spensa-exam.sch.id";

const firebaseConfig = {
  apiKey: "AIzaSyBEZDgW0jkBC5SoOuU_K2_ASC1WQHb9mJc",
  authDomain: "spensa-exam.firebaseapp.com",
  databaseURL: "https://spensa-exam-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "spensa-exam",
  storageBucket: "spensa-exam.firebasestorage.app",
  messagingSenderId: "271874016758",
  appId: "1:271874016758:web:2fe321f5f5c0429bf233d7",
  measurementId: "G-37034B0NP6"
};

export function isFirebaseConfigured() {
  return Boolean(firebaseConfig.apiKey && firebaseConfig.databaseURL);
}

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

export { app, auth, db };

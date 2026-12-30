<script setup lang="ts">
import { ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { useAuthStore } from '../stores/auth';
import logoPmoEmblem from '../assets/logo-pmo-emblem.png';

const auth = useAuthStore();
const router = useRouter();
const route = useRoute();

// Default kredensial (terisi otomatis di balik layar untuk kemudahan dev)
const email = ref('finance@pmoutama.demo.id');
const password = ref('DemoErp!2026');
const showPassword = ref(false);
const loading = ref(false);
const errorMsg = ref(
  route.query.sesi === 'berakhir' ? 'Sesi Anda sudah berakhir. Silakan masuk kembali.' : ''
);

async function handleLogin() {
  errorMsg.value = '';
  if (!email.value.trim() || !password.value) {
    errorMsg.value = 'Email dan kata sandi wajib diisi.';
    return;
  }

  loading.value = true;
  try {
    await auth.login(email.value.trim(), password.value);
    
    await router.push("/");
  } catch (err: any) {
    errorMsg.value = err.message || 'Kredensial tidak valid. Silakan periksa email dan kata sandi Anda.';
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <main class="login">
    <div class="identity">
      <div class="wordmark">
        <img :src="logoPmoEmblem" alt="" width="40" height="40">
        <div>PMO UTama<small>Universitas Terbuka</small></div>
      </div>
      <div class="campus">
        <p>Sistem Keuangan<br><em>dan Operasional</em></p>
        <img src="../assets/campus.webp" width="2172" height="724" alt="Ilustrasi Wisma Universitas Terbuka di Pondok Cabe">
      </div>
    </div>
    <section aria-labelledby="sign-in">
      <div class="login-card">
        <h1 id="sign-in">Masuk ke akun Anda</h1>
        <p class="intro">Gunakan akun PMO UTama untuk melanjutkan.</p>
        <div v-if="errorMsg" class="error-alert" role="alert">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="error-icon">
            <circle cx="12" cy="12" r="10"></circle>
            <line x1="12" y1="8" x2="12" y2="12"></line>
            <line x1="12" y1="16" x2="12.01" y2="16"></line>
          </svg>
          <span>{{ errorMsg }}</span>
        </div>

        <form class="login-form" @submit.prevent="handleLogin">
          <div class="form-item">
            <label for="login-email" class="item-label">
              <span>Email Pengguna</span>
              <span class="required-mark">*</span>
            </label>
            <div class="input-container">
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="field-icon icon-mail">
                <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"></path>
                <polyline points="22,6 12,13 2,6"></polyline>
              </svg>
              <input
                id="login-email"
                v-model="email"
                type="email"
                class="field-input"
                placeholder="nama@pmoutama.id"
                autocomplete="username"
                required
              />
            </div>
          </div>

          <div class="form-item">
            <div class="label-header">
              <label for="login-password" class="item-label">
                <span>Kata Sandi</span>
                <span class="required-mark">*</span>
              </label>
              <a href="mailto:admin@pmoutama.id?subject=Bantuan%20Akses%20ERP" class="forgot-link">
                Lupa sandi?
              </a>
            </div>
            <div class="input-container">
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                class="field-icon icon-lock"
              >
                <rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect>
                <path d="M7 11V7a5 5 0 0 1 10 0v4" class="lock-shackle"></path>
              </svg>
              <input
                id="login-password"
                v-model="password"
                :type="showPassword ? 'text' : 'password'"
                class="field-input"
                placeholder="Masukkan kata sandi"
                autocomplete="current-password"
                required
              />
              <button
                type="button"
                class="password-toggle"
                :title="showPassword ? 'Sembunyikan sandi' : 'Tampilkan sandi'"
                :aria-label="showPassword ? 'Sembunyikan sandi' : 'Tampilkan sandi'"
                @click="showPassword = !showPassword"
              >
                <svg v-if="!showPassword" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"></path>
                  <circle cx="12" cy="12" r="3"></circle>
                </svg>
                <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"></path>
                  <line x1="1" y1="1" x2="23" y2="23"></line>
                </svg>
              </button>
            </div>
          </div>

          <button type="submit" class="login-submit-btn" :disabled="loading">

            <span v-if="loading" role="status">Memeriksa akun…</span>
            <span v-else class="btn-text-row">
              <span>Masuk ke Sistem ERP</span>
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" class="submit-arrow">
                <line x1="5" y1="12" x2="19" y2="12"></line>
                <polyline points="12 5 19 12 12 19"></polyline>
              </svg>
            </span>
          </button>
        </form>
      </div>
    </section>
  </main>
</template>

<style scoped>
.login {
  display:grid; grid-template-columns:1.16fr 1fr; min-height:100dvh;
  background:white; color:#132d48; padding:20px;
}
.identity {
  background:#edf3f6; border-radius:22px; display:flex; flex-direction:column;
  padding:clamp(26px,3vw,56px); min-width:0;
}
.wordmark { display:flex; align-items:center; gap:12px; font-size:20px; line-height:1.2; font-weight:700; letter-spacing:-.035em }
.wordmark img { object-fit:contain }
.wordmark small { display:block; color:#526779; font-size:12px; font-weight:500; letter-spacing:.01em; margin-top:4px }
.campus { margin:auto 0; padding:48px 0; text-align:center }
.campus p { margin:0 0 clamp(32px,7vh,86px); font:clamp(42px,4.55vw,84px)/1.04 Georgia,serif; letter-spacing:-.045em }
.campus em { color:#225687 }
.campus img { width:100%; height:auto; display:block; mix-blend-mode:multiply }
section { display:grid; align-items:center; justify-items:center; padding:44px clamp(30px,5vw,90px) }
.login-card { width:min(100%,390px) }
h1 { font-size:clamp(26px,2.25vw,34px); letter-spacing:-.045em; font-weight:650; line-height:1.2; margin:0 }
.intro { margin:10px 0 34px; color:#59697c; font-size:14px }
.login-form { display:grid; gap:20px }
.item-label,.forgot-link { font-size:13px; font-weight:550 }
.required-mark { color:#b53727 }
.label-header,.btn-text-row { display:flex; align-items:center; gap:9px }
.label-header { justify-content:space-between }
.forgot-link { color:#14518c; text-decoration:none }
.forgot-link:hover { text-decoration:underline }
.input-container { position:relative; display:flex; align-items:center; margin-top:8px }
.field-input { width:100%; height:48px; border-radius:9px; padding:0 44px 0 42px; color:inherit; background:#fff; border:1px solid #cbd5de; font:inherit; transition:box-shadow .18s,border-color .18s }
.field-input:focus { border-color:#306699; outline:none; box-shadow:0 0 0 3px #2465ad17 }
.field-icon { position:absolute; left:15px; color:#72859a; pointer-events:none }
.input-container:focus-within .field-icon { color:#174c82 }
.password-toggle { position:absolute; right:0; width:44px; height:44px; display:grid; place-items:center; border:none; background:none; color:#566883; cursor:pointer }
.login-submit-btn { margin-top:7px; padding:0 18px; height:49px; color:white; background:#123f70; border:none; border-radius:9px; font-size:15px; font-weight:550; cursor:pointer; transition:background .18s }
.login-submit-btn:hover { background:#082f58 }
.login-submit-btn:disabled { opacity:.75; cursor:wait }
.btn-text-row { justify-content:center }
.submit-arrow { transition:transform .2s }
.login-submit-btn:hover .submit-arrow { transform:translateX(4px) }
.error-alert { display:flex; gap:10px; color:#932d29; background:#fff2ef; padding:12px; border-radius:8px; margin-bottom:18px; font-size:13px }
.error-icon { flex-shrink:0 }
@media (max-width:840px) {
  .login { display:flex; flex-direction:column; padding:0 }
  .identity { padding:24px 24px 12px; border-radius:0 }
  .campus { padding:6px 0 0; align-self:center; width:min(100%,430px) }
  .campus p { display:none }
  section { padding:32px 24px }
  .intro { margin-bottom:24px }
}
@media (max-height:700px) and (max-width:840px) { .campus { display:none } .identity { padding-bottom:22px } }
</style>

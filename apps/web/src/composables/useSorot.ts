import { ref, nextTick } from 'vue';
import { useRoute } from 'vue-router';

/**
 * Penanda baris di daftar. Antrean Tugas membuka halaman dengan ?buka=<id>:
 * baris dokumen itu ditandai, filter dibuka bila barisnya tersembunyi, lalu halaman
 * bergulir ke baris tersebut. Saat pengguna membuka baris lain, tanda ikut pindah,
 * jadi setelah panel detail ditutup selalu terlihat dokumen mana yang terakhir dibuka.
 */
export function useSorot() {
  const route = useRoute();
  const sorotId = ref(typeof route.query.buka === 'string' ? route.query.buka : '');

  function tandai(id: string) {
    sorotId.value = id;
  }

  async function tampilkan(opsi: { terlihat: () => boolean; tampilkanSemua: () => void }) {
    if (!sorotId.value) return;
    if (!opsi.terlihat()) opsi.tampilkanSemua();
    await nextTick();
    document.querySelector('tr.is-sorot')?.scrollIntoView({ block: 'center' });
  }

  return { sorotId, tandai, tampilkan };
}

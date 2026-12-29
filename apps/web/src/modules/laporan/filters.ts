import { ref, watch, type Ref } from 'vue';
import { useRoute } from 'vue-router';
import { useAuthStore } from '../../stores/auth';

export const validMonth = /^20\d{2}-(0[1-9]|1[0-2])$/;

export function useBookMonth(monthlyView = true) {
  const route = useRoute();
  const userId = useAuthStore().user?.id;
  const key = 'accounting.month.' + userId;
  const today = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Jakarta', year: 'numeric', month: '2-digit',
  }).format(new Date());
  const saved = sessionStorage.getItem(key) || '';
  const month = ref(validMonth.test(saved) ? saved : today);
  watch(() => route.query.month, value => {
    if (typeof value === 'string' && validMonth.test(value)) month.value = value;
  }, { immediate: true });
  watch(month, value => {
    if (!validMonth.test(value)) return;
    sessionStorage.setItem(key, value);
    if (route.query.month === value || monthlyView) {
      sessionStorage.setItem('accounting.' + userId + '.period', 'FP-' + value);
    }
  }, { immediate: true, flush: 'sync' });
  return month;
}

export function useLedgerFilters(units: Ref<{id: string}[]>, periods: Ref<{id: string; code: string}[]>, monthly = false) {
  const month = useBookMonth(false);
  const prefix = 'accounting.' + useAuthStore().user?.id;
  const unitId = ref('');
  const periodId = ref('');
  const route = useRoute();

  function restore() {
    if (route.query.search) return;
    unitId.value = units.value.find(unit => unit.id === sessionStorage.getItem(prefix + '.unit'))?.id ?? '';
    const saved = sessionStorage.getItem(prefix + '.period');
    const code = saved === '' || (!monthly && saved?.startsWith('FY-')) ? saved : 'FP-' + month.value;
    periodId.value = periods.value.find(period => period.code === code)?.id ?? '';
  }

  watch(unitId, value => sessionStorage.setItem(prefix + '.unit', value));
  watch(periodId, id => {
    if (route.query.search && !id) return;
    const code = periods.value.find(period => period.id === id)?.code ?? '';
    sessionStorage.setItem(prefix + '.period', code);
    if (code.startsWith('FP-')) month.value = code.slice(3);
  });
  return { unitId, periodId, restore };
}

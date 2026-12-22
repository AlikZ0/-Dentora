<script setup lang="ts">
import type { Appointment, Client, Work } from '~/types/models'
import ClientSheet from './ClientSheet.vue'

/** `ClientSheet` for the printer: invisible on screen, alone on paper. */
defineProps<{ client: Client; visits: Appointment[]; works: Work[] }>()
</script>

<template>
  <Teleport to="body">
    <div class="print-sheet">
      <ClientSheet :client="client" :visits="visits" :works="works" />
    </div>
  </Teleport>
</template>

<style scoped>
.print-sheet { display: none; }

@media print {
  .print-sheet { display: block; }
}
</style>

<style>
/* `:has` keeps this from blanking other pages: the stylesheet stays loaded. */
@media print {
  body:has(> .print-sheet) > :not(.print-sheet) { display: none !important; }

  /* Dark theme would otherwise print on a black page. */
  :root:has(.print-sheet) { color-scheme: light; }
  body:has(> .print-sheet) { background: #fff; min-height: 0; }
}
</style>

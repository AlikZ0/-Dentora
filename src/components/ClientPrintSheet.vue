<script setup lang="ts">
import type { Appointment, Client, Work } from '~/types/models'
import { formatDateLong, todayIso } from '~/utils/datetime'
import { fullName } from '~/utils/format'
import { formatTime, formatVisitDay } from '~/utils/schedule'

/**
 * The sheet handed to the client: invisible on screen, and the only thing on
 * paper. It leaves out every notes field on purpose - those are the doctor's
 * own remarks, not something the client is meant to read.
 */
defineProps<{ client: Client; visits: Appointment[]; works: Work[] }>()
</script>

<template>
  <Teleport to="body">
    <article class="print-sheet">
      <h1>{{ fullName(client) }}</h1>
      <p v-if="client.phone">Телефон: {{ client.phone }}</p>
      <p v-if="client.email">E-mail: {{ client.email }}</p>
      <p>Дата прибытия: {{ formatDateLong(client.arrivalDate) }}</p>

      <section v-if="visits.length">
        <h2>Предстоящие визиты</h2>
        <ul>
          <li v-for="visit in visits" :key="visit.id">
            <strong>{{ formatVisitDay(visit.at) }}, {{ formatTime(visit.at) }}</strong>
            — {{ visit.title }} ({{ visit.durationMinutes }} мин)
          </li>
        </ul>
      </section>

      <section v-if="works.length">
        <h2>Выполненные работы</h2>
        <ul>
          <li v-for="work in works" :key="work.id">
            <strong>{{ formatDateLong(work.date) }}</strong> — {{ work.title }}
            <p v-if="work.description" class="description">{{ work.description }}</p>
          </li>
        </ul>
      </section>

      <p class="printed">Распечатано: {{ formatDateLong(todayIso()) }}</p>
    </article>
  </Teleport>
</template>

<style scoped>
.print-sheet { display: none; }

@media print {
  .print-sheet {
    display: block;
    color: #000;
    font-size: 12pt;
    overflow-wrap: anywhere;
  }

  h1 { font-size: 20pt; margin-bottom: 6pt; }
  h2 {
    font-size: 14pt;
    margin: 16pt 0 6pt;
    padding-bottom: 3pt;
    border-bottom: 1px solid #999;
    break-after: avoid;
  }

  ul { list-style: none; padding: 0; }
  li { padding: 4pt 0; break-inside: avoid; }
  .description { white-space: pre-wrap; }
  .printed { margin-top: 20pt; font-size: 9pt; color: #555; }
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

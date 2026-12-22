<script setup lang="ts">
import type { Appointment, Client, StoredFile, Work } from '~/types/models'
import { APPOINTMENT_STATUS_LABELS } from '~/types/models'
import { KIND_LABELS } from '~/services/files/attachments'
import type { SheetPhoto } from '~/services/pdf/photos'
import { formatDateLong, todayIso } from '~/utils/datetime'
import { fullName } from '~/utils/format'
import { formatTime, formatVisitDay } from '~/utils/schedule'

/**
 * The paper version of a client card, shared by printing and by the PDF.
 *
 * By default it is the sheet handed to the client, so the doctor's notes stay
 * out. `full` is the doctor's own copy: notes, past visits, photos and the file list.
 * Every `data-block` element is a unit the PDF never splits across pages.
 */
defineProps<{
  client: Client
  visits: Appointment[]
  works: Work[]
  full?: boolean
  pastVisits?: Appointment[]
  files?: StoredFile[]
  photos?: SheetPhoto[]
}>()
</script>

<template>
  <article class="sheet">
    <h1 data-block>{{ fullName(client) }}</h1>
    <p v-if="client.phone" data-block>Телефон: {{ client.phone }}</p>
    <p v-if="client.email" data-block>E-mail: {{ client.email }}</p>
    <p data-block>Дата прибытия: {{ formatDateLong(client.arrivalDate) }}</p>
    <p v-if="full && client.notes" class="pre" data-block>Заметки: {{ client.notes }}</p>

    <section v-if="visits.length">
      <h2 data-block data-keep>Предстоящие визиты</h2>
      <ul>
        <li v-for="visit in visits" :key="visit.id" data-block>
          <strong>{{ formatVisitDay(visit.at) }}, {{ formatTime(visit.at) }}</strong>
          — {{ visit.title }} ({{ visit.durationMinutes }} мин)
          <p v-if="full && visit.notes" class="pre">Заметки: {{ visit.notes }}</p>
        </li>
      </ul>
    </section>

    <section v-if="full && pastVisits?.length">
      <h2 data-block data-keep>История визитов</h2>
      <ul>
        <li v-for="visit in pastVisits" :key="visit.id" data-block>
          <strong>{{ formatVisitDay(visit.at) }}, {{ formatTime(visit.at) }}</strong>
          — {{ visit.title }} ({{ visit.durationMinutes }} мин),
          {{ APPOINTMENT_STATUS_LABELS[visit.status].toLowerCase() }}
          <p v-if="visit.notes" class="pre">Заметки: {{ visit.notes }}</p>
        </li>
      </ul>
    </section>

    <section v-if="works.length">
      <h2 data-block data-keep>Выполненные работы</h2>
      <ul>
        <li v-for="work in works" :key="work.id" data-block>
          <strong>{{ formatDateLong(work.date) }}</strong> — {{ work.title }}
          <p v-if="work.description" class="pre">{{ work.description }}</p>
          <p v-if="full && work.notes" class="pre">Заметки: {{ work.notes }}</p>
        </li>
      </ul>
    </section>

    <section v-if="full && photos?.length">
      <h2 data-block data-keep>Фотографии и снимки</h2>
      <figure v-for="photo in photos" :key="photo.file.id" data-block>
        <img :src="photo.src" :alt="photo.file.name" />
        <figcaption>
          {{ KIND_LABELS[photo.file.kind] }}, {{ formatDateLong(photo.file.createdAt) }}
        </figcaption>
      </figure>
    </section>

    <section v-if="full && files?.length">
      <h2 data-block data-keep>Файлы</h2>
      <ul>
        <li v-for="file in files" :key="file.id" data-block>
          {{ KIND_LABELS[file.kind] }}: {{ file.name }} ({{ formatDateLong(file.createdAt) }})
        </li>
      </ul>
    </section>

    <p class="printed" data-block>Дата документа: {{ formatDateLong(todayIso()) }}</p>
  </article>
</template>

<style scoped>
.sheet {
  color: #000;
  background: #fff;
  font-size: 12pt;
  line-height: 1.5;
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
.pre { white-space: pre-wrap; }
figure { padding: 6pt 0; text-align: center; break-inside: avoid; }
/* Only maximums: the picture keeps its own proportions. */
img { display: inline-block; max-width: 100%; max-height: 420px; width: auto; height: auto; }
figcaption { font-size: 10pt; color: #555; }
.printed { margin-top: 20pt; font-size: 9pt; color: #555; }
</style>

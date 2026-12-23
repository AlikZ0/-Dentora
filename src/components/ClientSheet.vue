<script setup lang="ts">
import { computed } from 'vue'
import type { Appointment, Client, StoredFile, Work } from '~/types/models'
import { APPOINTMENT_STATUS_LABELS } from '~/types/models'
import { useAppStore } from '~/stores/app'
import { KIND_LABELS } from '~/services/files/attachments'
import type { SheetPhoto } from '~/services/pdf/photos'
import { formatDateLong, todayIso } from '~/utils/datetime'
import { fullName } from '~/utils/format'
import { formatTime, formatVisitDay } from '~/utils/schedule'

/**
 * The paper version of a client card, shared by printing and by the PDF.
 *
 * By default it is the sheet handed to the client, so the doctor's notes stay
 * out. `full` is the doctor's own copy: notes, past visits, photos and the
 * file list, under a banner saying it is not for the patient.
 * Every `data-block` element is a unit the PDF never splits across pages.
 *
 * Colours are literal on purpose: paper does not follow the app's theme.
 */
const props = defineProps<{
  client: Client
  visits: Appointment[]
  works: Work[]
  full?: boolean
  pastVisits?: Appointment[]
  files?: StoredFile[]
  photos?: SheetPhoto[]
}>()

const app = useAppStore()

const nextVisit = computed(() => props.visits[0])
const laterVisits = computed(() => props.visits.slice(1))

/** Two to a row; a row is what moves to the next page. */
const photoRows = computed(() => {
  const photos = props.photos ?? []
  return Array.from({ length: Math.ceil(photos.length / 2) }, (_, i) => photos.slice(i * 2, i * 2 + 2))
})

/** Files whose picture is not already on the sheet. */
const listedFiles = computed(() => {
  const shown = new Set((props.photos ?? []).map((p) => p.file.id))
  return (props.files ?? []).filter((f) => !shown.has(f.id))
})
</script>

<template>
  <article class="sheet">
    <p v-if="full" class="internal" data-block>Внутренний документ — не для пациента</p>

    <header data-block>
      <div>
        <p v-if="app.settings.clinicName" class="clinic">{{ app.settings.clinicName }}</p>
        <p v-if="app.settings.clinicPhone" class="muted">{{ app.settings.clinicPhone }}</p>
      </div>
      <div class="right">
        <p class="doc-type">Карта пациента</p>
        <p class="muted">{{ formatDateLong(todayIso()) }}</p>
      </div>
    </header>

    <h1 data-block>{{ fullName(client) }}</h1>
    <dl data-block>
      <div v-if="client.phone">
        <dt>Телефон</dt>
        <dd>{{ client.phone }}</dd>
      </div>
      <div v-if="client.email">
        <dt>E-mail</dt>
        <dd>{{ client.email }}</dd>
      </div>
      <div>
        <dt>Дата прибытия</dt>
        <dd>{{ formatDateLong(client.arrivalDate) }}</dd>
      </div>
    </dl>
    <p v-if="full && client.notes" class="note" data-block>Заметки: {{ client.notes }}</p>

    <div v-if="nextVisit" class="next" data-block>
      <p class="label">Ближайший визит</p>
      <p class="when">{{ formatVisitDay(nextVisit.at) }}, {{ formatTime(nextVisit.at) }}</p>
      <p>{{ nextVisit.title }} ({{ nextVisit.durationMinutes }} мин)</p>
      <p v-if="full && nextVisit.notes" class="note">Заметки: {{ nextVisit.notes }}</p>
    </div>

    <section v-if="laterVisits.length">
      <h2 data-block data-keep>Следующие визиты</h2>
      <div v-for="visit in laterVisits" :key="visit.id" class="row" data-block>
        <p class="date">{{ formatVisitDay(visit.at) }}, {{ formatTime(visit.at) }}</p>
        <div>
          <p>{{ visit.title }} ({{ visit.durationMinutes }} мин)</p>
          <p v-if="full && visit.notes" class="note">Заметки: {{ visit.notes }}</p>
        </div>
      </div>
    </section>

    <section v-if="full && pastVisits?.length">
      <h2 data-block data-keep>История визитов</h2>
      <div v-for="visit in pastVisits" :key="visit.id" class="row" data-block>
        <p class="date">{{ formatVisitDay(visit.at) }}, {{ formatTime(visit.at) }}</p>
        <div>
          <p>
            {{ visit.title }} ({{ visit.durationMinutes }} мин),
            {{ APPOINTMENT_STATUS_LABELS[visit.status].toLowerCase() }}
          </p>
          <p v-if="visit.notes" class="note">Заметки: {{ visit.notes }}</p>
        </div>
      </div>
    </section>

    <section v-if="works.length">
      <h2 data-block data-keep>Выполненные работы</h2>
      <div v-for="work in works" :key="work.id" class="row" data-block>
        <p class="date">{{ formatDateLong(work.date) }}</p>
        <div>
          <p class="title">{{ work.title }}</p>
          <p v-if="work.description" class="pre">{{ work.description }}</p>
          <p v-if="full && work.notes" class="note">Заметки: {{ work.notes }}</p>
        </div>
      </div>
    </section>

    <section v-if="full && photoRows.length">
      <h2 data-block data-keep>Фотографии и снимки</h2>
      <div v-for="(row, index) in photoRows" :key="index" class="photos" data-block>
        <figure v-for="photo in row" :key="photo.file.id">
          <img :src="photo.src" :alt="photo.file.name" />
          <figcaption>
            {{ KIND_LABELS[photo.file.kind] }}, {{ formatDateLong(photo.file.createdAt) }}
          </figcaption>
        </figure>
      </div>
    </section>

    <section v-if="full && listedFiles.length">
      <h2 data-block data-keep>Файлы</h2>
      <div v-for="file in listedFiles" :key="file.id" class="row" data-block>
        <p class="date">{{ formatDateLong(file.createdAt) }}</p>
        <p>{{ KIND_LABELS[file.kind] }}: {{ file.name }}</p>
      </div>
    </section>
  </article>
</template>

<style scoped>
.sheet {
  color: #111827;
  background: #fff;
  font-size: 11pt;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

p { margin: 0; }
.muted { color: #6b7280; font-size: 9.5pt; }
.pre { white-space: pre-wrap; }
.note { white-space: pre-wrap; color: #4b5563; font-style: italic; }

.internal {
  margin-bottom: 10pt;
  padding: 6pt 10pt;
  border: 1.5px solid #a01818;
  color: #a01818;
  font-weight: 700;
  text-align: center;
}

header {
  display: flex;
  justify-content: space-between;
  gap: 16pt;
  padding-bottom: 8pt;
  border-bottom: 2.5px solid #1d4ed8;
}
.clinic { font-size: 15pt; font-weight: 700; color: #1d4ed8; }
.right { margin-left: auto; text-align: right; }
.doc-type { font-weight: 700; }

h1 { font-size: 19pt; margin: 14pt 0 6pt; }
h2 {
  margin: 16pt 0 0;
  padding-bottom: 4pt;
  border-bottom: 1px solid #9ca3af;
  font-size: 12.5pt;
  color: #1d4ed8;
  break-after: avoid;
}

dl { display: flex; flex-wrap: wrap; gap: 6pt 28pt; margin: 0 0 6pt; }
dt { color: #6b7280; font-size: 9pt; }
dd { margin: 0; font-weight: 600; }

.next {
  margin-top: 12pt;
  padding: 8pt 12pt;
  border-left: 4px solid #1d4ed8;
  background: #eaf1ff;
  break-inside: avoid;
}
.label { color: #1d4ed8; font-size: 9pt; font-weight: 700; text-transform: uppercase; }
.when { font-size: 14pt; font-weight: 700; }

.row {
  display: grid;
  grid-template-columns: 120pt 1fr;
  align-items: start;
  gap: 12pt;
  padding: 6pt 0;
  border-bottom: 1px solid #e5e7eb;
  break-inside: avoid;
}
.date { color: #4b5563; font-weight: 600; }
.title { font-weight: 700; }

.photos {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12pt;
  padding-top: 10pt;
  break-inside: avoid;
}
figure { margin: 0; text-align: center; }
/* Only maximums: the picture keeps its own proportions. */
img { display: inline-block; max-width: 100%; max-height: 300px; width: auto; height: auto; }
figcaption { font-size: 9pt; color: #6b7280; }
</style>

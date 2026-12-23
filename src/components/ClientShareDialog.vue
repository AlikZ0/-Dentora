<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import type { Appointment, Client, StoredFile, Work } from '~/types/models'
import { useToasts } from '~/composables/useToasts'
import { fileRepository } from '~/database/repositories/files'
import { downloadFile, supportsFileShare } from '~/services/files/download'
import { clientPdfName, renderPdf } from '~/services/pdf/clientPdf'
import { preparePhoto, type SheetPhoto } from '~/services/pdf/photos'
import { fullName } from '~/utils/format'
import AppButton from './AppButton.vue'
import AppModal from './AppModal.vue'
import ClientSheet from './ClientSheet.vue'

const props = defineProps<{
  open: boolean
  client: Client
  visits: Appointment[]
  pastVisits: Appointment[]
  works: Work[]
  files: StoredFile[]
}>()
const emit = defineEmits<{ close: [] }>()

const toasts = useToasts()
const full = ref(false)
const busy = ref(false)
const pdf = ref<File | null>(null)
const source = ref<HTMLElement | null>(null)
const photos = ref<SheetPhoto[]>([])
/** Bumped on every open and close, so a late render cannot resurface. */
let session = 0

watch(
  () => props.open,
  () => {
    session += 1
    busy.value = false
    pdf.value = null
    photos.value = []
  },
)

/** One at a time: x-rays are large, and a phone has little memory to spare. */
async function loadPhotos(): Promise<SheetPhoto[]> {
  const loaded: SheetPhoto[] = []
  let unreadable = 0
  for (const file of props.files.filter((f) => f.mimeType.startsWith('image/'))) {
    const blob = await fileRepository().getBlob(file.id)
    const src = blob && (await preparePhoto(blob))
    if (src) loaded.push({ file, src })
    else unreadable += 1
  }
  if (unreadable) {
    toasts.warning(`Не удалось вставить снимков: ${unreadable}. В PDF есть только их названия.`)
  }
  return loaded
}

async function build(withNotes: boolean): Promise<void> {
  const current = session
  full.value = withNotes
  busy.value = true
  try {
    photos.value = withNotes ? await loadPhotos() : []
    await nextTick()
    const sheet = source.value?.querySelector<HTMLElement>('.sheet')
    if (!sheet) throw new Error('sheet_missing')
    const file = await renderPdf(sheet, clientPdfName(props.client, withNotes))
    if (current === session) pdf.value = file
  } catch (error) {
    if (current === session) toasts.error(error, 'client.pdf')
  } finally {
    if (current === session) busy.value = false
  }
}

function save(file: File): void {
  downloadFile(file)
  toasts.success('PDF сохранён')
  emit('close')
}

/**
 * A separate tap on purpose: iOS only opens the share sheet straight from a
 * click, and building the PDF takes too long to still count as one.
 */
async function share(): Promise<void> {
  const file = pdf.value
  if (!file) return
  if (!supportsFileShare(file)) return save(file)
  try {
    await navigator.share({ files: [file], title: fullName(props.client) })
    emit('close')
  } catch (error) {
    if ((error as Error)?.name !== 'AbortError') save(file)
  }
}
</script>

<template>
  <AppModal :open="open" title="Поделиться карточкой" @close="emit('close')">
    <div class="stack">
      <template v-if="pdf">
        <p>PDF готов: <span class="strong break-word">{{ pdf.name }}</span></p>
        <AppButton variant="primary" block @click="share">Отправить</AppButton>
        <AppButton variant="ghost" block @click="save(pdf)">Скачать</AppButton>
      </template>

      <p v-else-if="busy" class="building" role="status">
        <span class="spinner" aria-hidden="true" /> Создаём PDF…
      </p>

      <template v-else>
        <AppButton variant="primary" block @click="build(false)">Для клиента</AppButton>
        <p class="tiny muted">Контакты, предстоящие визиты и работы. Без заметок врача.</p>
        <AppButton block @click="build(true)">Полная карточка</AppButton>
        <p class="tiny muted">
          Всё, включая фотографии, заметки врача и историю визитов. Не отправляйте клиенту.
        </p>
      </template>
    </div>

    <!-- The template the PDF is rendered from; never shown. -->
    <div v-if="open" ref="source" hidden>
      <ClientSheet
        :client="client"
        :visits="visits"
        :past-visits="pastVisits"
        :works="works"
        :files="files"
        :photos="photos"
        :full="full"
      />
    </div>
  </AppModal>
</template>

<style scoped>
.building {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  min-height: 88px;
}

.spinner {
  width: 20px;
  height: 20px;
  border: 2px solid var(--c-border-strong);
  border-top-color: var(--c-primary);
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}
</style>

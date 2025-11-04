import AdmZip from 'adm-zip'
import * as chardet from 'chardet'
import * as fs from 'fs-extra'
import * as iconv from 'iconv-lite'
import officeParser from 'officeparser'
import * as xml2js from 'xml2js'
import { isEpubFilePath, isOfficeFilePath } from '../shared/file-extensions'
import { getLogger } from './util'

const log = getLogger('file-parser')

// Helper function to decode HTML entities
function decodeHtmlEntities(text: string): string {
  // Handle hexadecimal entities like &#x6b64;
  text = text.replace(/&#x([0-9A-Fa-f]+);/g, (match, hex) => {
    try {
      return String.fromCharCode(parseInt(hex, 16))
    } catch (e) {
      return match // Return original if conversion fails
    }
  })

  // Handle decimal entities like &#123;
  text = text.replace(/&#(\d+);/g, (match, dec) => {
    try {
      return String.fromCharCode(parseInt(dec, 10))
    } catch (e) {
      return match // Return original if conversion fails
    }
  })

  // Handle named entities
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
}

// Simple concurrent map implementation using native Promise.allSettled
async function concurrentMap<T, R>(
  items: T[],
  mapper: (item: T, index: number) => Promise<R>,
  concurrency: number = 8
): Promise<R[]> {
  const results: R[] = []

  for (let i = 0; i < items.length; i += concurrency) {
    const batch = items.slice(i, i + concurrency)
    const batchNumber = Math.floor(i / concurrency) + 1
    const totalBatches = Math.ceil(items.length / concurrency)

    log.debug(`Processing batch ${batchNumber}/${totalBatches} with ${batch.length} items`)

    const batchResults = await Promise.allSettled(batch.map((item, batchIndex) => mapper(item, i + batchIndex)))

    // Extract successful results
    for (const result of batchResults) {
      if (result.status === 'fulfilled') {
        results.push(result.value)
      }
    }
  }

  return results
}

export async function parseFile(filePath: string) {
  if (isOfficeFilePath(filePath)) {
    try {
      const data = await officeParser.parseOfficeAsync(filePath)
      return data
    } catch (error) {
      log.error(error)
      throw error
    }
  }

  if (isEpubFilePath(filePath)) {
    try {
      const data = await parseEpub(filePath)
      return data
    } catch (error) {
      log.error(error)
      throw error
    }
  }

  // Read first 4KB for encoding detection to avoid memory issues with large files
  const stats = await fs.stat(filePath)
  const sampleSize = Math.min(4096, stats.size)

  // Read sample using createReadStream for partial file reading
  const sampleBuffer = new Uint8Array(sampleSize)
  const fd = await fs.promises.open(filePath, 'r')
  await fd.read(sampleBuffer, 0, sampleSize, 0)
  await fd.close()

  // Detect encoding from sample
  const detectedEncoding = chardet.detect(sampleBuffer)
  const encoding = detectedEncoding || 'utf8'

  log.debug(`Detected encoding for ${filePath}: ${encoding}`)

  // Read full file as buffer and convert with detected encoding
  const fileBuffer = await fs.readFile(filePath)
  const data = iconv.decode(fileBuffer, encoding)
  return data
}

export async function parseEpub(filePath: string): Promise<string> {
  try {
    const zip = new AdmZip(filePath)
    const parser = new xml2js.Parser()

    // Read container.xml to find the .opf file
    const containerEntry = zip.getEntry('META-INF/container.xml')
    if (!containerEntry) {
      throw new Error('Invalid EPUB: META-INF/container.xml not found')
    }

    const containerXml = containerEntry.getData().toString('utf8')
    const containerData = await parser.parseStringPromise(containerXml)
    const opfPath = containerData.container.rootfiles[0].rootfile[0].$['full-path']

    log.debug(`Found OPF file at: ${opfPath}`)

    // Read and parse the .opf file
    const opfEntry = zip.getEntry(opfPath)
    if (!opfEntry) {
      throw new Error(`OPF file not found: ${opfPath}`)
    }

    const opfXml = opfEntry.getData().toString('utf8')
    const opfData = await parser.parseStringPromise(opfXml)
    const pkg = opfData.package

    // Extract metadata
    const metadata = pkg.metadata[0]
    const title = metadata['dc:title'] ? metadata['dc:title'][0] : 'Unknown'
    const creator = metadata['dc:creator'] ? metadata['dc:creator'][0] : 'Unknown'

    log.info('EPUB metadata:', { title, creator })

    // Get the spine (reading order)
    const spine = pkg.spine[0].itemref || []
    const manifest = pkg.manifest[0].item || []

    // Create a map of manifest items
    const manifestMap = new Map()
    for (const item of manifest) {
      manifestMap.set(item.$.id, item.$.href)
    }

    // Get ordered list of content files
    const contentFiles: string[] = []
    for (const itemref of spine) {
      const idref = itemref.$.idref
      const href = manifestMap.get(idref)
      if (href) {
        contentFiles.push(href)
      }
    }

    log.info(`Found ${contentFiles.length} content files in spine`)

    // Get the base path for content files (directory containing .opf)
    const basePath = opfPath.includes('/') ? opfPath.substring(0, opfPath.lastIndexOf('/') + 1) : ''

    // Helper function to process a single content file
    const processContentFile = async (href: string): Promise<string | null> => {
      try {
        const fullPath = basePath + href
        const entry = zip.getEntry(fullPath)

        if (!entry) {
          log.warn(`Content file not found: ${fullPath}`)
          return null
        }

        const content = entry.getData().toString('utf8')

        // Remove HTML tags and extract plain text
        let plainText = content.replace(/<[^>]*>/g, '') // Remove HTML tags

        // Decode HTML entities (including hex)
        plainText = decodeHtmlEntities(plainText)
          .replace(/\s+/g, ' ') // Replace multiple whitespaces with single space
          .trim()

        return plainText || null
      } catch (error) {
        log.warn(`Failed to read content file ${href}, skipping:`, error)
        return null
      }
    }

    // Extract text from all content files using concurrent processing
    log.info(`Starting concurrent processing of ${contentFiles.length} content files with concurrency: 8`)

    const chapterResults = await concurrentMap(contentFiles, processContentFile, 8)
    const chapterTexts = chapterResults.filter((text: string | null) => text !== null) as string[]
    log.info(`Successfully processed ${chapterTexts.length}/${contentFiles.length} content files`)

    const fullText = chapterTexts.join('\n\n')

    if (!fullText) {
      throw new Error('No readable text content found in EPUB file')
    }

    log.info(`Successfully extracted ${fullText.length} characters from ${chapterTexts.length} content files`)
    return fullText
  } catch (error) {
    log.error('Error parsing EPUB:', error)
    throw error
  }
}

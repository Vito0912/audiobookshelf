const axios = require('axios').default
const Logger = require('../Logger')
const { isValidASIN, levenshteinDistance } = require('../utils/index')
const { version } = require('../../package.json')

const markets = {
  us: ['com', 'en-US'],
  ca: ['ca', 'en-CA'],
  uk: ['co.uk', 'en-GB'],
  au: ['com.au', 'en-AU'],
  fr: ['fr', 'fr-FR'],
  de: ['de', 'de-DE'],
  jp: ['co.jp', 'ja-JP'],
  it: ['it', 'it-IT'],
  in: ['in', 'en-IN'],
  es: ['es', 'es-ES'],
  br: ['com.br', 'pt-BR']
}

// Media includes the title, contributors, cover and basic product attributes
const productParams = {
  response_groups: 'media,product_details,product_extended_attrs,rating,series,category_ladders,relationships',
  image_sizes: '3200'
}

/**
 * @typedef AuthorSearchObj
 * @property {string} asin
 * @property {string} description
 * @property {string|null} image
 * @property {string} name
 */

class Audible {
  /**
   * Extract the base Audible SKU, dropping any two-letter language suffix
   *
   * @param {string|null} value Title or identifier supplied for lookup
   * @returns {string|null} Uppercase catalog SKU, or null for other input
   */
  static parseSKU(value) {
    if (typeof value !== 'string') return null

    const normalized = value.trim().toUpperCase()
    const match = normalized.match(/^([A-Z]{2}_[A-Z0-9]{4}_\d{6})(?:[A-Z]{2})?$/)
    return match?.[1] || null
  }

  /**
   * Send a request to the regional Audible API
   * Unknown marketplace codes default to the US marketplace
   *
   * @param {string} region Audible marketplace code, such as "br" or "uk"
   * @param {string} path Endpoint relative to the API version
   * @param {Object} params Query parameters
   * @param {number} [timeout=10000] Request timeout in milliseconds
   * @returns {Promise<Object|null>} Response body, or null if the request fails
   */
  async request(region, path, params, timeout) {
    const [domain, locale] = Object.hasOwn(markets, region) ? markets[region] : markets.us

    try {
      const { data } = await axios.get(`https://api.audible.${domain}/1.0/${path}`, {
        headers: {
          'User-Agent': `audiobookshelf/${version} (https://audiobookshelf.org)`,
          'Accept-Language': locale
        },
        params,
        timeout: timeout > 0 ? timeout : 10000
      })

      return data
    } catch (error) {
      Logger.error(`[Audible] Request failed for ${path}`, error.message)
      return null
    }
  }

  /**
   * Audible will sometimes send sequences with "Book 1" or "2, Dramatized Adaptation"
   * @see https://github.com/advplyr/audiobookshelf/issues/2380
   * @see https://github.com/advplyr/audiobookshelf/issues/1339
   *
   * @param {string} seriesName
   * @param {string} sequence
   * @returns {string}
   */
  cleanSeriesSequence(seriesName, sequence) {
    if (!sequence) return ''
    // match any number with optional decimal (e.g, 1 or 1.5 or .5)
    let numberFound = sequence.match(/\.\d+|\d+(?:\.\d+)?/)
    let updatedSequence = numberFound ? numberFound[0] : sequence
    if (sequence !== updatedSequence) {
      Logger.debug(`[Audible] Series "${seriesName}" sequence was cleaned from "${sequence}" to "${updatedSequence}"`)
    }
    return updatedSequence
  }

  /**
   * Preserve author credits even when Audible omits an individual contributor ID
   *
   * @param {Object} product Audible catalog product
   * @returns {{name: string, asin?: string}[]} Author credits in catalog order
   */
  getAuthors(product) {
    const credits = product.authors || []
    const namedCredits = credits.filter(({ name }) => name?.trim())

    return namedCredits.map(({ name, asin }) => ({ name: name.trim(), asin }))
  }

  /**
   * @param {Object} product Audible catalog product
   * @returns {boolean} Whether the product can represent a library item
   */
  isMatchableProduct(product) {
    if (!product?.asin) return false

    return product.content_delivery_type !== 'PodcastParent' && product.content_delivery_type !== 'PodcastSeason'
  }

  /**
   * Map podcast episodes to their show and ordinary audiobooks to their catalog series
   *
   * @param {Object} product Audible catalog product
   * @returns {{series: string, sequence: string}[]} Series and positions for the book editor
   */
  getSeries(product) {
    if (product.content_delivery_type === 'PodcastEpisode') {
      const show = product.relationships?.find((entry) => entry.content_delivery_type === 'PodcastParent' && entry.title)
      if (show) {
        const position = show.sort ?? product.episode_number ?? ''
        return [{ series: show.title, sequence: String(position) }]
      }
    }

    return (product.series || [])
      .filter((entry) => entry.title)
      .map(({ title, sequence }) => ({
        series: title,
        sequence: this.cleanSeriesSequence(title, sequence)
      }))
  }

  /**
   * Convert an Audible catalog product to an Audiobookshelf search result
   *
   * @param {Object} item Product from a search or direct ASIN lookup
   * @param {string} region Audible marketplace code, such as "br" or "uk"
   * @returns {Object} Book metadata with duration in minutes
   */
  cleanResult(item, region) {
    const genres = new Set()
    const tags = new Set()

    for (const { ladder } of item.category_ladders || []) {
      const [genre, ...subcategories] = ladder || []
      if (genre?.name) genres.add(genre.name)

      for (const category of subcategories) {
        if (category.name) tags.add(category.name)
      }
    }

    const series = this.getSeries(item)
    const authors = this.getAuthors(item)
    const { language } = item
    const releaseDate = item.release_date || item.issue_date

    return {
      title: item.title,
      subtitle: item.subtitle || null,
      authors,
      author: authors.map(({ name }) => name).join(', ') || null,
      narrator: item.narrators?.map(({ name }) => name).join(', ') || null,
      publisher: item.publisher_name,
      publishedYear: releaseDate?.split('-')[0] || null,
      description: item.publisher_summary || item.merchandising_summary || null,
      cover: item.product_images?.[3200] || null,
      asin: item.asin,
      isbn: item.isbn,
      genres: genres.size ? [...genres] : null,
      tags: tags.size ? [...tags] : null,
      series: series.length ? series : null,
      language: language ? language.charAt(0).toUpperCase() + language.slice(1) : null,
      duration: Number(item.runtime_length_min) || 0,
      region,
      rating: item.rating?.overall_distribution?.average_rating ?? null,
      abridged: item.format_type === 'abridged',
      explicit: typeof item.is_adult_product === 'boolean' ? item.is_adult_product : undefined
    }
  }

  /**
   *
   * @param {string} title
   * @param {string} author
   * @param {string} asin
   * @param {string} region
   * @param {number} [timeout] response timeout in ms
   * @returns {Promise<Object[]>}
   */
  async search(title, author, asin, region, timeout) {
    if (!Object.hasOwn(markets, region)) region = 'us'

    let sku
    for (const id of new Set([asin?.toUpperCase(), title?.toUpperCase()])) {
      sku = Audible.parseSKU(id)
      if (sku) break

      if (!isValidASIN(id)) continue

      const data = await this.request(region, `catalog/products/${id}`, productParams, timeout)
      if (data?.product?.asin) {
        if (!this.isMatchableProduct(data.product)) return []
        return [this.cleanResult(data.product, region)]
      }
    }

    if (!sku && !title && !author) return []

    const params = {
      ...productParams,
      num_results: 10,
      products_sort_by: 'Relevance',
      ...(sku ? { keywords: sku } : { title, author: author || undefined })
    }

    const data = await this.request(region, 'catalog/products', params, timeout)
    const products = (data?.products || []).filter((item) => this.isMatchableProduct(item))
    const matches = sku ? products.filter((item) => !item.sku || Audible.parseSKU(item.sku) === sku) : products

    return matches.map((item) => this.cleanResult(item, region))
  }

  /**
   * Collect distinct author credits from books matching Audible's author filter
   *
   * @param {string} name Author name to match
   * @param {string} region Audible marketplace code, such as "br" or "uk"
   * @returns {Promise<Array<{asin: string, name: string}>>} Candidates with contributor IDs
   */
  async authorASINsRequest(name, region) {
    const data = await this.request(region, 'catalog/products', {
      author: name,
      response_groups: 'contributors',
      num_results: 10,
      products_sort_by: 'Relevance'
    })

    const candidates = new Map()
    for (const product of data?.products || []) {
      for (const author of this.getAuthors(product)) {
        if (isValidASIN(author.asin)) candidates.set(`${author.asin}:${author.name}`, author)
      }
    }

    return [...candidates.values()]
  }

  /**
   * Fetch the contributor profile for the closest matching author name
   *
   * @param {string} name Author name to match
   * @param {string} region Audible marketplace code, such as "br" or "uk"
   * @param {number} [maxLevenshtein=3] Maximum edit distance allowed for a match
   * @returns {Promise<AuthorSearchObj|null>} Matching profile, or null if no suitable profile is available
   */
  async findAuthorByName(name, region, maxLevenshtein = 3) {
    const candidates = await this.authorASINsRequest(name, region)

    let closest = null
    let bestDistance = Infinity

    for (const candidate of candidates) {
      const distance = levenshteinDistance(candidate.name, name.trim())
      if (distance < bestDistance && distance <= maxLevenshtein) {
        closest = candidate
        bestDistance = distance
      }
    }

    return closest ? this.findAuthorByASIN(closest.asin, region) : null
  }

  /**
   * Request a contributor profile in the language of the selected marketplace
   *
   * @param {string} asin Contributor ASIN
   * @param {string} region Audible marketplace code, such as "br" or "uk"
   * @returns {Promise<AuthorSearchObj|null>} Localized author profile, or null if unavailable
   */
  async findAuthorByASIN(asin, region) {
    asin = asin?.toUpperCase()
    if (!isValidASIN(asin)) return null

    const [, locale] = Object.hasOwn(markets, region) ? markets[region] : markets.us
    const data = await this.request(region, `catalog/contributors/${asin}`, { locale })
    const author = data?.contributor
    if (!author?.name) return null

    return {
      asin,
      name: author.name.trim(),
      description: author.bio?.trim() || '',
      image: author.profile_image_url || null
    }
  }

  /**
   * Fetch chapter metadata and convert timing fields for the chapter editor
   *
   * @param {string} asin Audiobook ASIN
   * @param {string} region Audible marketplace code, such as "br" or "uk"
   * @returns {Promise<Object|null>} Chapters and runtime information, or null if no chapters are available
   */
  async getChaptersByASIN(asin, region) {
    asin = asin?.toUpperCase()
    if (!isValidASIN(asin)) return null

    const data = await this.request(region, `content/${asin}/metadata`, {
      response_groups: 'chapter_info,always-returned,content_reference,content_url',

      // Consider a quality toggle in the chapter editor because Audible can return
      // different chapters and runtimes for the same ASIN at different qualities
      quality: 'High'
    })

    const info = data?.content_metadata?.chapter_info
    if (!info?.chapters?.length) return null

    return {
      asin,
      brandIntroDurationMs: info.brandIntroDurationMs,
      brandOutroDurationMs: info.brandOutroDurationMs,
      runtimeLengthMs: info.runtime_length_ms,
      runtimeLengthSec: info.runtime_length_sec,
      isAccurate: info.is_accurate,
      chapters: info.chapters.map((chapter) => ({
        title: chapter.title || '',
        lengthMs: chapter.length_ms,
        startOffsetMs: chapter.start_offset_ms,
        startOffsetSec: chapter.start_offset_sec
      }))
    }
  }
}

module.exports = Audible

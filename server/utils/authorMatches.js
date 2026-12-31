const { LRUCache } = require('lru-cache')
const Database = require('../Database')
const SocketAuthority = require('../SocketAuthority')
const { isValidASIN } = require('./index')

// The manual match form submits author names and the selected book ASIN
const pendingMatches = new LRUCache({ max: 1000, ttl: 30 * 60 * 1000 })

/**
 * Keep contributor IDs until a manual match is applied without changing authors during search
 *
 * @param {string} itemId Library item being matched
 * @param {Object[]} results Audible book search results
 */
function rememberAuthorMatches(itemId, results) {
  for (const { asin, authors } of results) {
    if (asin && authors?.length) pendingMatches.set(`${itemId}:${asin}`, authors)
  }
}

/**
 * Fill missing ASINs only for linked authors with a single matching contributor ID
 *
 * @param {Object} libraryItem Book with loaded authors
 * @param {string} bookAsin Selected book ASIN
 * @param {{name: string, asin?: string}[]} [contributors] Author credits from a quick match
 * @returns {Promise<boolean>} Whether an author ASIN was saved
 */
async function saveAuthorMatches(libraryItem, bookAsin, contributors) {
  const credits = contributors || pendingMatches.get(`${libraryItem.id}:${bookAsin}`)
  if (!credits?.length) return false

  // Exclude ambiguous names instead of choosing between different contributors
  const idsByName = new Map()
  for (const { name, asin } of credits) {
    if (!isValidASIN(asin)) continue

    const key = name.trim().toLowerCase()
    if (!idsByName.has(key)) idsByName.set(key, new Set())
    idsByName.get(key).add(asin)
  }

  let updated = false
  for (const author of libraryItem.media.authors) {
    if (author.asin) continue

    const ids = idsByName.get(author.name.trim().toLowerCase())
    if (ids?.size !== 1) continue

    const [asin] = ids
    const [count] = await Database.authorModel.update({ asin }, { where: { id: author.id, asin: author.asin ?? null } })
    if (!count) continue

    author.asin = asin
    const numBooks = await Database.bookAuthorModel.getCountForAuthor(author.id)
    SocketAuthority.libraryEmitter('author_updated', author.toOldJSONExpanded(numBooks), libraryItem.libraryId)
    updated = true
  }

  return updated
}

module.exports = { rememberAuthorMatches, saveAuthorMatches }

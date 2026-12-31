const Audible = require('../../../server/providers/Audible')
const { expect } = require('chai')
const sinon = require('sinon')

describe('Audible', () => {
  let audible

  beforeEach(() => {
    audible = new Audible()
  })

  describe('cleanSeriesSequence', () => {
    it('should return an empty string if sequence is falsy', () => {
      const result = audible.cleanSeriesSequence('Series Name', null)
      expect(result).to.equal('')
    })

    it('should return the sequence as is if it does not contain a number', () => {
      const result = audible.cleanSeriesSequence('Series Name', 'part a')
      expect(result).to.equal('part a')
    })

    it('should return the sequence as is if contains just a number', () => {
      const result = audible.cleanSeriesSequence('Series Name', '2')
      expect(result).to.equal('2')
    })

    it('should return the sequence as is if contains just a number with decimals', () => {
      const result = audible.cleanSeriesSequence('Series Name', '2.3')
      expect(result).to.equal('2.3')
    })

    it('should extract and return the first number from the sequence', () => {
      const result = audible.cleanSeriesSequence('Series Name', 'Book 1')
      expect(result).to.equal('1')
    })

    it('should extract and return the number with decimals from the sequence', () => {
      const result = audible.cleanSeriesSequence('Series Name', 'Book 1.5')
      expect(result).to.equal('1.5')
    })

    it('should extract and return the number even if it has no leading zero', () => {
      const result = audible.cleanSeriesSequence('Series Name', 'Book .5')
      expect(result).to.equal('.5')
    })
  })

  describe('cleanResult', () => {
    const baseItem = {
      title: 'Some Book',
      format_type: 'unabridged'
    }

    it('should set explicit to true when is_adult_product is true', () => {
      const result = audible.cleanResult({ ...baseItem, is_adult_product: true })
      expect(result.explicit).to.equal(true)
    })

    it('should set explicit to false when is_adult_product is false', () => {
      const result = audible.cleanResult({ ...baseItem, is_adult_product: false })
      expect(result.explicit).to.equal(false)
    })

    it('omits the explicit flag from match responses when Audible supplies no rating', () => {
      for (const item of [baseItem, { ...baseItem, is_adult_product: null }]) {
        const result = audible.cleanResult(item)
        expect(result.explicit).to.be.undefined
        expect(JSON.parse(JSON.stringify(result))).not.to.have.property('explicit')
      }
    })
  })

  describe('Audible API', () => {
    let get
    const asin = 'B0077DEH7A'
    const base = 'https://api.audible.com.br/1.0/'

    beforeEach(() => {
      get = sinon.stub(require('axios').default, 'get')
    })

    afterEach(() => sinon.restore())

    it('gets full details for multiple books in one search and shares those options with ASIN lookup', async () => {
      const product = {
        asin,
        title: 'The Stand',
        authors: [{ name: 'Stephen King' }],
        category_ladders: [{ ladder: [{ name: 'Fiction' }, { name: 'Horror' }] }],
        product_images: { 3200: 'large' },
        series: [{ title: 'Test', sequence: 'Book 2' }]
      }

      get.onFirstCall().resolves({ data: { products: [product, { asin: 'B000000001' }] } })
      get.onSecondCall().resolves({ data: { product } })

      const results = await audible.search('The Stand', 'Stephen King', null, 'br')
      expect(results).to.have.length(2)
      sinon.assert.calledOnce(get)

      const [url, options] = get.firstCall.args
      expect(url).to.equal(base + 'catalog/products')
      expect(options.headers['User-Agent']).to.match(/^audiobookshelf\//)
      expect(options.params.response_groups).to.equal('media,product_details,product_extended_attrs,rating,series,category_ladders,relationships')
      expect(options.params.image_sizes).to.equal('3200')

      expect(results[0]).to.deep.include({
        author: 'Stephen King',
        cover: 'large',
        genres: ['Fiction'],
        tags: ['Horror'],
        series: [{ series: 'Test', sequence: '2' }]
      })

      expect(await audible.search('', null, asin.toLowerCase(), 'br')).to.deep.equal([results[0]])
      sinon.assert.calledTwice(get)
      expect(get.secondCall.args[0]).to.equal(base + 'catalog/products/' + asin)
      expect(get.secondCall.args[1].params.response_groups).to.equal(options.params.response_groups)
      expect(get.secondCall.args[1].params.image_sizes).to.equal('3200')
    })

    describe('podcast episodes', () => {
      const show = { asin: 'B08JJPGGTZ', content_delivery_type: 'PodcastParent', title: 'The Magnus Archives' }
      const season = { asin: 'B08JJ4Z9KY', content_delivery_type: 'PodcastSeason', title: 'season 3' }
      const episode = {
        asin: 'B08JM77H98',
        sku: 'PC_8003_840747',
        title: 'MAG 88 - Dig',
        content_delivery_type: 'PodcastEpisode',
        episode_number: '8',
        issue_date: '2017-12-14',
        runtime_length_min: 20,
        relationships: [
          { ...season, sort: '9' },
          { ...show, sort: '100' }
        ]
      }

      it('keeps books and episodes in a mixed search and uses the show-wide position', async () => {
        get.resolves({ data: { products: [show, season, episode, { asin, title: 'Book' }] } })

        const results = await audible.search(show.title, null, null, 'us')

        sinon.assert.calledOnce(get)
        expect(results.map((result) => result.asin)).to.deep.equal([episode.asin, asin])
        expect(results[0]).to.deep.include({
          title: episode.title,
          duration: 20,
          publishedYear: '2017',
          author: null,
          series: [{ series: show.title, sequence: '100' }]
        })
      })

      it('uses the episode number when the show has no sort position', async () => {
        get.resolves({ data: { product: { ...episode, relationships: [show] } } })

        const [result] = await audible.search(episode.asin, null, null, 'us')

        expect(result.asin).to.equal(episode.asin)
        expect(result.series).to.deep.equal([{ series: show.title, sequence: '8' }])
        sinon.assert.calledOnce(get)
      })

      it('matches an episode SKU without requiring a show or season', async () => {
        get.resolves({ data: { products: [{ ...episode, relationships: [] }] } })

        const [result] = await audible.search(episode.sku + 'US', null, null, 'us')

        expect(get.firstCall.args[1].params.keywords).to.equal(episode.sku)
        expect(result.asin).to.equal(episode.asin)
        expect(result.series).to.equal(null)
      })

      for (const [sku, container] of [
        ['PD_8001_072749', show],
        ['PS_8001_210844', season]
      ]) {
        it(`recognizes ${sku} but excludes the podcast container by content type`, async () => {
          get.resolves({ data: { products: [{ ...container, sku }] } })

          expect(await audible.search(sku, null, null, 'us')).to.deep.equal([])
          sinon.assert.calledOnce(get)
          expect(get.firstCall.args[1].params.keywords).to.equal(sku)
        })
      }

      it('does not use a show ASIN as an episode or fetch its children', async () => {
        get.resolves({ data: { product: show } })

        expect(await audible.search(show.asin, null, null, 'us')).to.deep.equal([])
        sinon.assert.calledOnce(get)
      })
    })

    for (const [input, sku] of [
      ['OR_ORIG_001880US', 'OR_ORIG_001880'],
      ['xy_ab12_123456', 'XY_AB12_123456'],
      ['BK_ADKO_007560', 'BK_ADKO_007560'],
      ['BK_ACX0_551750DE', 'BK_ACX0_551750'],
      ['bk_potr_000553br', 'BK_POTR_000553']
    ]) {
      it(`searches for ${input} using only the base SKU as keywords`, async () => {
        get.resolves({ data: { products: [{ asin, sku }] } })

        const results = await audible.search(input, 'Ignored author', null, 'br')
        sinon.assert.calledOnce(get)

        const [url, { params }] = get.firstCall.args
        expect(url).to.equal(base + 'catalog/products')
        expect(params.keywords).to.equal(sku)
        expect(params).not.to.have.any.keys('title', 'author')
        expect(params.response_groups).to.include('product_details')
        expect(results[0].asin).to.equal(asin)
      })
    }

    it('keeps titles containing an embedded SKU as ordinary title searches', async () => {
      get.resolves({ data: { products: [] } })
      const title = 'Book BK_ADKO_007560'
      await audible.search(title, 'Author', null, 'us')
      expect(get.firstCall.args[1].params).to.include({ title, author: 'Author' })
    })

    it('does not split a missing SKU into fuzzy title searches', async () => {
      get.resolves({ data: { products: [] } })
      const finder = require('../../../server/finders/BookFinder')
      expect(await finder.search(null, 'audible.br', 'BK_POTR_000553BR')).to.deep.equal([])
      sinon.assert.calledOnce(get)
    })

    it('requests the matching contributor in Brazilian Portuguese', async () => {
      const person = { asin: 'B000AQ0842', name: 'Stephen King' }
      const authors = [{ name: 'Stephen King' }, { asin: 'B000AQ74UI', name: 'Peter Straub' }, person]

      get.onFirstCall().resolves({ data: { products: [{ authors }, { authors: [person] }] } })
      get.onSecondCall().resolves({ data: { contributor: { name: 'Stephen King', bio: 'Bio', profile_image_url: 'image' } } })

      const author = await audible.findAuthorByName('Stephen King', 'br')

      expect(get.firstCall.args[0]).to.equal(base + 'catalog/products')
      expect(get.firstCall.args[1].params).to.include({ author: 'Stephen King', response_groups: 'contributors' })
      sinon.assert.calledTwice(get)
      expect(author).to.deep.equal({ asin: person.asin, name: 'Stephen King', description: 'Bio', image: 'image' })
      expect(get.secondCall.args[0]).to.equal(base + 'catalog/contributors/' + person.asin)
      expect(get.secondCall.args[1].params.locale).to.equal('pt-BR')
    })

    it('loads chapter metadata with editor timing fields', async () => {
      const chapter = { title: 'Intro', start_offset_ms: 0, start_offset_sec: 0, length_ms: 1200 }
      const info = { brandIntroDurationMs: 200, runtime_length_ms: 1200, chapters: [chapter] }
      get.resolves({ data: { content_metadata: { chapter_info: info } } })

      const result = await audible.getChaptersByASIN(asin, 'br')

      const [url, options] = get.firstCall.args
      expect(url).to.equal(base + 'content/' + asin + '/metadata')
      expect(options.headers).not.to.have.property('Authorization')
      expect(result.brandIntroDurationMs).to.equal(200)
      expect(result.runtimeLengthMs).to.equal(1200)
      expect(result.chapters[0]).to.deep.equal({ title: 'Intro', startOffsetMs: 0, startOffsetSec: 0, lengthMs: 1200 })
    })
  })
})

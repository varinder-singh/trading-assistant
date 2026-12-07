import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { ref } from 'vue'
import ProfilePage from '../../app/pages/profile.vue'

describe('ProfilePage.vue', () => {
  let mockPutPayloads: any[] = []

  beforeEach(() => {
    mockPutPayloads = []

    // Mock Nuxt globals used by profile.vue
    ;(globalThis as any).useSupabaseUser = () => ref({ id: 'user-123', email: 'trader@example.com' })
    ;(globalThis as any).navigateTo = vi.fn()
    ;(globalThis as any).useFetch = vi.fn(async (url: string, opts?: any) => {
      if (opts?.method === 'PUT') {
        mockPutPayloads.push(opts.body)
        return { data: ref({ success: true }), error: ref(null) }
      }
      if (url === '/api/profile') {
        return {
          data: ref({
            id: 'user-123',
            fullName: null, // Empty fullName (as in user screenshot)
            email: 'trader@example.com',
            tradeMode: 'PAPER',
            allowedUniverses: 'INDEX_OPTIONS,EQUITY,STOCK_OPTIONS',
            stockOptionPreference: 'PREFER_OPTIONS_IF_LISTED',
            equityHoldingMode: 'MIS',
            equityRiskPerTrade: 1500,
            maxActivePositions: 10,
            maxIndexPositions: 2,
            maxDailyTrades: 30,
            enablePullbackEntry: true,
          }),
          error: ref(null),
        }
      }
      return { data: ref([]), error: ref(null) }
    })
    ;(globalThis as any).$fetch = vi.fn(async (url: string, opts?: any) => {
      if (url === '/api/profile') {
        if (opts?.method === 'PUT') {
          mockPutPayloads.push(opts.body)
          return { success: true, profile: opts.body }
        }
        return {
          id: 'user-123',
          fullName: null,
          email: 'trader@example.com',
          tradeMode: 'PAPER',
          allowedUniverses: 'INDEX_OPTIONS,EQUITY,STOCK_OPTIONS',
          stockOptionPreference: 'PREFER_OPTIONS_IF_LISTED',
          equityHoldingMode: 'MIS',
          equityRiskPerTrade: 1500,
          maxActivePositions: 10,
          maxIndexPositions: 2,
          maxDailyTrades: 30,
          enablePullbackEntry: true,
        }
      }
      if (url === '/api/profile/connections') return []
      return {}
    })
  })

  it('renders a scrollable viewport container (h-screen overflow-y-auto)', async () => {
    const wrapper = mount(ProfilePage, {
      global: {
        stubs: {
          NuxtLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()

    const scrollContainer = wrapper.find('[data-test="profile-scroll-container"]')
    expect(scrollContainer.exists()).toBe(true)
    expect(scrollContainer.classes()).toContain('h-screen')
    expect(scrollContainer.classes()).toContain('overflow-y-auto')
  })

  it('keeps Save Changes button enabled when fullName is empty and saves Reserved NIFTY Index Slots changes', async () => {
    const wrapper = mount(ProfilePage, {
      global: {
        stubs: {
          NuxtLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()

    const saveBtn = wrapper.find('[data-test="save-profile-btn"]')
    expect(saveBtn.exists()).toBe(true)
    // Save button MUST be enabled even though fullName is empty
    expect((saveBtn.element as HTMLButtonElement).disabled).toBe(false)

    // Change Reserved NIFTY Index Slots from 2 to 8 (matching user screenshot)
    const indexSlotsInput = wrapper.find('[data-test="max-index-positions-input"]')
    expect(indexSlotsInput.exists()).toBe(true)
    await indexSlotsInput.setValue('8')

    // Verify dynamic helper text updates stock slot allocation (10 - 8 = 2 slots)
    expect(wrapper.text()).toContain('Stocks get up to 2 slots')

    // Submit form to save changes
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    // Verify PUT /api/profile was called and saved the updated records
    expect(mockPutPayloads).toHaveLength(1)
    expect(mockPutPayloads[0]).toMatchObject({
      allowedUniverses: 'INDEX_OPTIONS,EQUITY,STOCK_OPTIONS',
      stockOptionPreference: 'PREFER_OPTIONS_IF_LISTED',
      equityHoldingMode: 'MIS',
      equityRiskPerTrade: 1500,
      maxActivePositions: 10,
      maxIndexPositions: 8,
      maxDailyTrades: 30,
      enablePullbackEntry: true,
    })
    expect(wrapper.text()).toContain('Settings updated successfully!')
  })

  it('allows user to change Total Active Positions (10), Reserved Slots (2), and Daily Trades (30) to custom values and persists them', async () => {
    const wrapper = mount(ProfilePage, {
      global: {
        stubs: {
          NuxtLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()

    // Change 10 -> 16
    const activePositionsInput = wrapper.find('[data-test="max-active-positions-input"]')
    await activePositionsInput.setValue('16')

    // Change 2 -> 6
    const indexPositionsInput = wrapper.find('[data-test="max-index-positions-input"]')
    await indexPositionsInput.setValue('6')

    // Change 30 -> 45
    const dailyTradesInput = wrapper.find('[data-test="max-daily-trades-input"]')
    await dailyTradesInput.setValue('45')

    // Dynamic stock slot helper text: 16 - 6 = 10 slots
    expect(wrapper.text()).toContain('Stocks get up to 10 slots')

    // Submit form
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(mockPutPayloads).toHaveLength(1)
    expect(mockPutPayloads[0]).toMatchObject({
      maxActivePositions: 16,
      maxIndexPositions: 6,
      maxDailyTrades: 45,
    })
    expect(wrapper.text()).toContain('Settings updated successfully!')
  })

  it('allows user to enable US Market with Alpaca and save custom Alpaca credentials', async () => {
    const wrapper = mount(ProfilePage, {
      global: {
        stubs: {
          NuxtLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()

    // 1. Toggle US Market checkbox
    const usMarketCheckbox = wrapper.find('[data-test="enable-us-market-checkbox"]')
    expect(usMarketCheckbox.exists()).toBe(true)
    await usMarketCheckbox.setValue(true)

    // 2. Select Alpaca Trading Mode: LIVE
    const modeSelect = wrapper.find('[data-test="alpaca-mode-select"]')
    expect(modeSelect.exists()).toBe(true)
    await modeSelect.setValue('LIVE')

    // 3. Input Alpaca API Key and Secret
    const keyInput = wrapper.find('[data-test="alpaca-api-key-input"]')
    expect(keyInput.exists()).toBe(true)
    await keyInput.setValue('PK_TEST_USER_KEY_123')

    const secretInput = wrapper.find('[data-test="alpaca-api-secret-input"]')
    expect(secretInput.exists()).toBe(true)
    await secretInput.setValue('SK_TEST_USER_SECRET_456')

    // Submit form
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(mockPutPayloads).toHaveLength(1)
    expect(mockPutPayloads[0]).toMatchObject({
      enableUsMarket: true,
      alpacaTradingMode: 'LIVE',
      alpacaApiKey: 'PK_TEST_USER_KEY_123',
      alpacaApiSecret: 'SK_TEST_USER_SECRET_456',
    })
    expect(wrapper.text()).toContain('Settings updated successfully!')
  })

  it('allows user to disconnect and remove Alpaca credentials', async () => {
    // Setup with existing alpaca connection
    ;(globalThis as any).$fetch = vi.fn(async (url: string, opts?: any) => {
      if (url === '/api/profile/connections') {
        return [
          {
            id: 'conn-alpaca',
            brokerName: 'alpaca',
            isActive: true,
            apiKey: 'PK_TEST_KEY_EXISTING',
            hasApiSecret: true,
            tradingMode: 'PAPER',
          },
        ]
      }
      if (url === '/api/profile/broker?name=alpaca' && opts?.method === 'DELETE') {
        return { success: true }
      }
      return {}
    })
    window.confirm = vi.fn().mockReturnValue(true)

    const wrapper = mount(ProfilePage, {
      global: {
        stubs: {
          NuxtLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()

    const disconnectBtn = wrapper.find('[data-test="disconnect-alpaca-btn"]')
    expect(disconnectBtn.exists()).toBe(true)
    await disconnectBtn.trigger('click')
    await flushPromises()

    expect(window.confirm).toHaveBeenCalled()
    expect((globalThis as any).$fetch).toHaveBeenCalledWith('/api/profile/broker?name=alpaca', {
      method: 'DELETE',
    })
  })

  it('saves per-asset-class capital allocation & max-loss limits and sends null when max loss is left blank (100% capital risk)', async () => {
    const wrapper = mount(ProfilePage, {
      global: {
        stubs: {
          NuxtLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()

    await wrapper.find('[data-test="index-options-capital-input"]').setValue('100000')
    await wrapper.find('[data-test="index-options-risk-input"]').setValue('5000')
    await wrapper.find('[data-test="equity-capital-input"]').setValue('50000')
    await wrapper.find('[data-test="equity-risk-input"]').setValue('')
    await wrapper.find('[data-test="stock-options-capital-input"]').setValue('40000')
    await wrapper.find('[data-test="stock-options-risk-input"]').setValue('')

    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(mockPutPayloads).toHaveLength(1)
    expect(mockPutPayloads[0]).toMatchObject({
      indexOptionsCapital: 100000,
      indexOptionsRiskPerTrade: 5000,
      equityCapital: 50000,
      equityRiskPerTrade: null,
      stockOptionsCapital: 40000,
      stockOptionsRiskPerTrade: null,
    })
  })

  it('loads, saves, and clears the profile-configured Daily Loss Kill-Switch (maxDailyLoss)', async () => {
    const baseFetch = (globalThis as any).$fetch
    ;(globalThis as any).$fetch = vi.fn(async (url: string, opts?: any) => {
      if (url === '/api/profile' && !opts?.method) {
        return {
          ...(await baseFetch(url, opts)),
          maxDailyLoss: 4500,
        }
      }
      return baseFetch(url, opts)
    })

    const wrapper = mount(ProfilePage, {
      global: {
        stubs: {
          NuxtLink: { template: '<a><slot /></a>' },
        },
      },
    })
    await flushPromises()

    const lossInput = wrapper.find('[data-test="max-daily-loss-input"]')
    expect(lossInput.exists()).toBe(true)
    expect((lossInput.element as HTMLInputElement).value).toBe('4500')

    await lossInput.setValue('3000')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(mockPutPayloads).toHaveLength(1)
    expect(mockPutPayloads[0]).toMatchObject({ maxDailyLoss: 3000 })

    await lossInput.setValue('')
    await wrapper.find('form').trigger('submit.prevent')
    await flushPromises()

    expect(mockPutPayloads).toHaveLength(2)
    expect(mockPutPayloads[1]).toMatchObject({ maxDailyLoss: null })
  })
})

// =============================================================
//  CONFIGURAÇÕES DO SITE — aqui você muda preços, área e regras.
//  Depois de mudar, salve no GitHub e o Render atualiza sozinho.
// =============================================================

module.exports = {
  // Nome que aparece no site (pode mudar no Render: BUSINESS_NAME)
  businessName: process.env.BUSINESS_NAME || 'Logan Private Car',

  // Telefone público para o cliente mandar mensagem (opcional).
  // Deixe vazio para não mostrar. No Render: PUBLIC_PHONE
  publicPhone: process.env.PUBLIC_PHONE || '',

  // Instagram da Vanessa (propaganda no site)
  instagram: 'vanessamarquezphoto',

  // Ponto de saída do motorista (usado só no cálculo, o cliente não vê)
  home: process.env.HOME_ADDRESS || 'East Bridgewater, MA',

  // Aeroporto Logan — uma ponta da viagem é SEMPRE o Logan
  logan: { lat: 42.3656, lng: -71.0096, name: 'Boston Logan International Airport (BOS)' },

  pricing: {
    // Preço Comfort = milhas do caminho completo (casa → cliente → Logan → casa) × valor por milha
    ratePerLoopMile: 1.05,
    minimumPrice: 50,
    // XL = Comfort + 40%
    xlMultiplier: 1.40,
    // Sinal cobrado na reserva
    depositPercent: 0.35,
    // Preços fixos combinados para algumas cidades (Comfort). XL = +40%.
    townOverrides: {
      Plymouth: 100,
      Quincy: 60,
      Cambridge: 50,
      Brookline: 50,
    },
    // Nosso preço nunca passa de 90% da estimativa mais barata (Uber ou Lyft)
    maxShareOfCompetitor: 0.90,
  },

  // Estimativa de quanto Uber/Lyft cobram na MESMA corrida agendada.
  // Calibrado com médias públicas: Plymouth→Logan ≈ $101 e Quincy→Logan ≈ $53 (UberX).
  // Confira de vez em quando no app da Uber e ajuste se precisar.
  competitors: {
    uberXBase: 37,
    uberXPerMile: 1.6,
    comfortMultiplier: 1.3, // Uber Comfort ≈ UberX × 1.3
    xlMultiplier: 1.6,      // UberXL ≈ UberX × 1.6
    reservationFee: 12,     // taxa de agendamento (Uber Reserve)
    lyftFactor: 0.97,       // Lyft ≈ 3% abaixo da Uber
  },

  // ÁREA DE ATENDIMENTO — só Massachusetts, ao sul da I-90 / dentro da I-95 até a South Shore
  serviceArea: {
    states: ['MA', 'RI', 'NH'],
    minLat: 41.40,       // sul: Newport, Fall River, New Bedford
    maxLat: 42.95,       // norte: Nashua, Derry (NH)
    minLon: -71.70,      // oeste: Marlborough, Milford, Providence, Warwick
    maxLon: -69.90,      // leste: Cape Cod (Barnstable)
    maxLegMiles: 85,     // distância máxima entre o cliente e o Logan
    minLegMiles: 1.5,    // endereço dentro do aeroporto não vale
    extraAllowedTowns: [],  // ex.: ['Framingham'] para liberar uma cidade
    blockedTowns: [],       // ex.: ['Revere'] para bloquear uma cidade
  },

  booking: {
    minHoursAhead: 3,    // reserva com pelo menos 3 horas de antecedência
    maxDaysAhead: 180,
    refundHours: 48,     // cancelou com 48h ou mais → devolve o sinal
  },

  vehicles: {
    comfort: { maxPassengers: 4 },
    xl: { maxPassengers: 7 },
  },
};

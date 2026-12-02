#pragma once
#include <Arduino.h>

// =========================================================================
// 1. PINAGEM DA PCB (ESP32-WROOM)
// =========================================================================
constexpr int PINO_SDA    = 21;
constexpr int PINO_SCL    = 22;
constexpr int PINO_MOSFET = 25;

// Enderecos I2C
constexpr uint8_t ADDR_MAX30105 = 0x57;
constexpr uint8_t ADDR_ADS1115  = 0x48;
constexpr uint8_t ADDR_LCD_1    = 0x27;
constexpr uint8_t ADDR_LCD_2    = 0x3F;

// =========================================================================
// 2. WI-FI E API (SITE DO MATHEUS)
// =========================================================================
constexpr bool HABILITAR_WIFI      = true;
constexpr bool HABILITAR_ENVIO_API = false; // Mude para true quando tiver a URL final

const char* const WIFI_SSID = "NOME_DA_REDE_WIFI";
const char* const WIFI_PASS = "SENHA_DO_WIFI";
const char* const API_URL   = "https://site-do-matheus.vercel.app/api/leituras";
const char* const API_TOKEN = "SEU_TOKEN_AQUI"; // Opcional (header Authorization)
const char* const DEVICE_ID = "ESP32-PPG-PCB-01";

constexpr unsigned long INTERVALO_ENVIO_ATIVO_MS   = 1000;  // Envia a cada 1s com dedo
constexpr unsigned long INTERVALO_HEARTBEAT_MS     = 30000; // Status a cada 30s sem dedo
constexpr unsigned long INTERVALO_RECONEXAO_WIFI   = 15000;

// =========================================================================
// 3. ECONOMIA DE ENERGIA E DETECCAO DE DEDO (MAX30105)
// =========================================================================
constexpr uint8_t  MAX_LED_STANDBY        = 0x14;  // ~4 mA (IR baixo so p/ detectar dedo)
constexpr uint8_t  MAX_LED_ATIVO          = 0x3F;  // ~12.5 mA (coleta completa RED + IR)
constexpr uint32_t MAX_IR_LIMIAR_ENTRADA  = 25000; // Acorda quando IR passar disso
constexpr uint32_t MAX_IR_LIMIAR_SAIDA    = 45000; // Volta p/ standby abaixo disso (em modo ativo)
constexpr uint32_t MAX_VALOR_SATURACAO    = 260000;// Teto do ADC de 18 bits (262143)

// =========================================================================
// 4. FILTRO DIGITAL (SOFTWARE)
// =========================================================================
constexpr float EMA_ALPHA_OPTICO = 0.25f; // 0.1 = muito suave | 0.5 = mais rapido
constexpr float EMA_ALPHA_TENSAO = 0.20f;
constexpr int   AMOSTRAS_MEDIANA = 5;     // Ciclos OFF-ON-OFF por leitura do 940nm

// =========================================================================
// 5. LIMITES DE DIAGNOSTICO ELETRICO (VALIDACAO DA PCB)
// =========================================================================
// MCP6002 + BPW34 (Referencia esperada no escuro: ~1.65V)
constexpr float MCP_TENSAO_MIN_CRITICA = 0.80f; // Abaixo: curto, sem 3.3V ou pino flutuando
constexpr float MCP_TENSAO_REF_MIN     = 1.35f; // Limite inferior da faixa saudavel
constexpr float MCP_TENSAO_REF_MAX     = 2.20f; // Limite superior (acima = luz vazando/divisor fora)
constexpr float MCP_TENSAO_SATURADA    = 3.12f; // Acima: amplificador saturado no teto
constexpr float MCP_JITTER_MAX_V       = 0.15f; // Oscilacao > 150mV sem LED = ruído/trilha aberta

// MOSFET IRLZ44N + LED 940nm
constexpr float LED940_DELTA_MIN_OK_MV  = 12.0f;  // Minimo positivo p/ confirmar pulso optico
constexpr float LED940_DELTA_INVERT_MV  = -15.0f; // Negativo forte = BPW34 invertido
constexpr float LED940_TENSAO_SAT_V     = 3.22f;  // Pulso bateu no limite de 3.3V
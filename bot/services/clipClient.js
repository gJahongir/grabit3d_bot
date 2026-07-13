const { pipeline, RawImage, AutoTokenizer, CLIPModel } = require('@huggingface/transformers');

// Modelni faqat bir marta yuklaymiz (og'ir jarayon), keyin qayta ishlatamiz
let imageExtractorPromise = null;
let clipModelPromise = null;
let textTokenizerPromise = null;

/**
 * Rasm uchun CLIP feature extraction pipeline'ni qaytaradi.
 * Birinchi chaqiruvda model yuklanadi, keyingilarida keshdan oladi.
 */
function getImageExtractor() {
  if (!imageExtractorPromise) {
    const modelName = process.env.CLIP_MODEL || 'Xenova/clip-vit-base-patch32';
    console.log(`⏳ CLIP rasm modeli yuklanmoqda: ${modelName}...`);
    imageExtractorPromise = pipeline('image-feature-extraction', modelName, {
      fetch_options: {
        timeout: 300000
      }
    })
      .then((extractor) => {
        console.log(`✅ CLIP rasm modeli tayyor: ${modelName}`);
        return extractor;
      })
      .catch((err) => {
        console.error('❌ CLIP rasm modeli yuklanmadi:', err.message);
        imageExtractorPromise = null;
        throw err;
      });
  }
  return imageExtractorPromise;
}

/**
 * Umumiy CLIPModel (u keshdagi model.onnx faylidan tezda yuklanadi).
 */
function getCLIPModel() {
  if (!clipModelPromise) {
    const modelName = process.env.CLIP_MODEL || 'Xenova/clip-vit-base-patch32';
    console.log(`⏳ CLIP model yuklanmoqda: ${modelName}...`);
    clipModelPromise = CLIPModel.from_pretrained(modelName, {
      fetch_options: {
        timeout: 300000
      }
    })
      .then((model) => {
        console.log(`✅ CLIP model tayyor: ${modelName}`);
        return model;
      })
      .catch((err) => {
        console.error('❌ CLIP model yuklanmadi:', err.message);
        clipModelPromise = null;
        throw err;
      });
  }
  return clipModelPromise;
}

/**
 * CLIP tokenizer'ni qaytaradi.
 */
function getTextTokenizer() {
  if (!textTokenizerPromise) {
    const modelName = process.env.CLIP_MODEL || 'Xenova/clip-vit-base-patch32';
    console.log(`⏳ CLIP tokenizer yuklanmoqda: ${modelName}...`);
    textTokenizerPromise = AutoTokenizer.from_pretrained(modelName)
      .then((tokenizer) => {
        console.log(`✅ CLIP tokenizer tayyor: ${modelName}`);
        return tokenizer;
      })
      .catch((err) => {
        console.error('❌ CLIP tokenizer yuklanmadi:', err.message);
        textTokenizerPromise = null;
        throw err;
      });
  }
  return textTokenizerPromise;
}

/**
 * Rasm faylini CLIP orqali vektorga (embedding) aylantiradi.
 */
async function getImageEmbedding(imagePath) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const extractor = await getImageExtractor();
      const image = await RawImage.read(imagePath);
      const output = await extractor(image, { pooling: 'mean', normalize: true });
      return Array.from(output.data);
    } catch (err) {
      lastError = err;
      if (attempt === 1) {
        console.warn(`⚠️ Rasm embedding xatoligi (qayta urinilmoqda): ${err.message}`);
        imageExtractorPromise = null;
      }
    }
  }
  throw lastError;
}

/**
 * Matn so'rovini CLIP orqali vektorga aylantiradi.
 * CLIPModel text encoderi orqali hisoblaydi.
 */
async function getTextEmbedding(text) {
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const [tokenizer, model] = await Promise.all([
        getTextTokenizer(),
        getCLIPModel()
      ]);

      const inputs = tokenizer(text, { padding: true, truncation: true });
      
      // Matn embeddingini umumiy CLIP modelning get_text_features metodi bilan olamiz
      const output = await model.get_text_features(inputs);
      const embeddingData = Array.from(output.data);

      // Normallashtirish
      const norm = Math.sqrt(embeddingData.reduce((sum, v) => sum + v * v, 0));
      if (norm > 0) {
        for (let i = 0; i < embeddingData.length; i++) {
          embeddingData[i] /= norm;
        }
      }

      return embeddingData;
    } catch (err) {
      lastError = err;
      if (attempt === 1) {
        console.warn(`⚠️ Matn embedding xatoligi (qayta urinilmoqda): ${err.message}`);
        clipModelPromise = null;
        textTokenizerPromise = null;
      }
    }
  }
  throw lastError;
}

/**
 * Ikki vektor orasidagi cosine similarity'ni hisoblaydi.
 */
function cosineSimilarity(a, b) {
  let dot = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
  }
  return dot;
}

/**
 * Bot ishga tushganda modellar oldindan yuklanadi.
 */
async function preloadModels() {
  console.log('🔄 CLIP modellarini oldindan yuklash boshlandi...');
  try {
    await Promise.all([
      getTextTokenizer(),
      getCLIPModel(),
      getImageExtractor()
    ]);
    console.log('✅ Barcha CLIP modellari tayyor!');
  } catch (err) {
    console.warn('⚠️ CLIP modellarini oldindan yuklashda xatolik:', err.message);
  }
}

module.exports = { getImageEmbedding, getTextEmbedding, cosineSimilarity, preloadModels };
const express = require('express');
const router = express.Router();
const Article = require('../models/Article');
const Notification = require('../models/Notification');
const { protect, admin } = require('../middleware/authMiddleware');
const multer = require('multer');
const path = require('path');
const supabase = require('../utils/supabase');

const storage = multer.memoryStorage();

const upload = multer({
  storage,
  fileFilter: function (req, file, cb) {
    checkFileType(file, cb);
  },
});

const uploadToSupabase = async (file, folder = 'articles') => {
  const fileName = `${folder}/${Date.now()}-${file.originalname.replace(/[^a-zA-Z0-9.]/g, '_')}`;
  const { data, error } = await supabase.storage
    .from(process.env.SUPABASE_STORAGE_BUCKET || 'journal-files')
    .upload(fileName, file.buffer, {
      contentType: file.mimetype,
      upsert: false
    });

  if (error) throw error;

  const { data: { publicUrl } } = supabase.storage
    .from(process.env.SUPABASE_STORAGE_BUCKET || 'journal-files')
    .getPublicUrl(fileName);

  return publicUrl;
};


function checkFileType(file, cb) {
  const filetypes = /pdf|doc|docx/;
  // Check extension
  const extname = filetypes.test(path.extname(file.originalname).toLowerCase());
  // Check mimetype
  const allowedMimes = [
      'application/pdf',
      'application/msword', // .doc
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document', // .docx
      'application/octet-stream', // sometimes sent by browsers
      'application/zip', // docx is invalidly detected as zip sometimes
      'application/x-zip-compressed'
  ];
  const mimetype = allowedMimes.includes(file.mimetype);

  if (extname && mimetype) {
    return cb(null, true);
  } else {
    console.log('File upload rejected. Mime:', file.mimetype, 'Ext:', path.extname(file.originalname));
    cb('Error: Information files only (PDF, DOC, DOCX)!');
  }
}



// @desc    Upload PDF
// @route   POST /api/articles/upload
// @access  Private/Admin
router.post('/upload', protect, admin, upload.single('pdf'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ message: 'No file uploaded' });
    }
    const publicUrl = await uploadToSupabase(req.file, 'final-pdfs');
    res.send(publicUrl);
  } catch (error) {
    console.error('Supabase upload error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
});


// @desc    Get next article number for a specific volume/issue
// @route   GET /api/articles/next-number
// @access  Private/Admin
router.get('/next-number', protect, admin, async (req, res) => {
    try {
        const { query } = req;
        // Construct the issue string to match how we save it, e.g. "Vol 1, Issue 2"
        // The frontend sends volume=1, issue=2
        let issueString = `Vol ${query.volume}, Issue ${query.issue}`;
        
        if (query.title) {
            issueString = query.title;
        }
        
        // Count articles with this issue string
        const count = await Article.countDocuments({ issue: issueString });
        const nextNumber = count + 1;
        
        res.json({ nextArticleNumber: nextNumber });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// @desc    Get logged in user's articles
// @route   GET /api/articles/my-articles
// @access  Private
router.get('/my-articles', protect, async (req, res) => {
  try {
    const articles = await Article.find({ submittedBy: req.user._id });
    res.json(articles);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// @desc    Get articles assigned to logged in reviewer
// @route   GET /api/articles/assigned
// @access  Private (Reviewer)
router.get('/assigned', protect, async (req, res) => {
    try {
        const articles = await Article.find({ 'reviewers.user': req.user._id });
        res.json(articles);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// @desc    Get dashboard stats
// @route   GET /api/articles/stats
// @access  Private (Admin)
router.get('/stats', protect, admin, async (req, res) => {
    try {
        const total = await Article.countDocuments({});
        const pending = await Article.countDocuments({ status: { $in: ['submitted', 'under_review'] } });
        const published = await Article.countDocuments({ status: 'published' });
        const rejected = await Article.countDocuments({ status: 'rejected' });
        
        res.json({ total, pending, published, rejected });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

const Redis = require('ioredis');
let redisClient;

if (process.env.REDIS_URL) {
  redisClient = new Redis(process.env.REDIS_URL);
  redisClient.on('error', (err) => console.error('Redis Client Error', err));
}

// Helper to get from cache or db - Removed
// const getOrSetCache = async (key, cb) => { ... }

// ... (other imports stay same, assume file continues) ...

// @desc    Get all articles with pagination
// @route   GET /api/articles
// @access  Public
router.get('/', async (req, res) => {
  try {
    const articles = await Article.find({}).sort({ createdAt: -1 });
    res.json(articles);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// @desc    Get single article
// @route   GET /api/articles/by-slug/:volume/:issue/:articleNumber
// @access  Public
router.get('/by-slug/:volume/:issue/:articleNumber', async (req, res) => {
  try {
    const { volume, issue, articleNumber } = req.params;
    
    // Parse volume1 -> 1, issue1 -> 1, article1 -> 1
    const volNum = volume.replace(/\D/g, '');
    const issueNum = issue.replace(/\D/g, '');
    const artNum = articleNumber.replace(/\D/g, '');

    const issueString = `Vol ${volNum}, Issue ${issueNum}`;
    
    const article = await Article.findOne({ 
      issue: issueString, 
      articleNumber: Number(artNum),
      status: 'published' // Optional: ensure it's published, though searching by these means it likely is
    });

    if (article) {
      res.json(article);
    } else {
      res.status(404).json({ success: false, message: 'Article not found' });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// @route   GET /api/articles/:id
// @access  Public
router.get('/:id', async (req, res) => {
  try {
    const article = await Article.findById(req.params.id);

    if (article) {
      res.json(article);
    } else {
      res.status(404).json({ success: false, message: 'Article not found' });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});



// Helper to clear cache
// Helper to clear cache - Removed
// const clearCache = async (key) => { ... }

// @desc    Create a new article
// @route   POST /api/articles
// @access  Private
router.post('/', protect, upload.fields([{ name: 'manuscript', maxCount: 1 }, { name: 'coverLetter', maxCount: 1 }]), async (req, res) => {
  const { 
    title, 
    abstract, 
    authors, 
    content,
    paperType,
    keywords,
    suggestedReviewers,
    opposedReviewers,
    hasFunding,
    funders,
    wasConferenceAccepted,
    conferenceName,
    wantsReviewerRole 
  } = req.body;

  try {
    // Upgrade user to reviewer if requested
    if (wantsReviewerRole === 'true' && req.user.role === 'author') {
        req.user.role = 'reviewer';
        await req.user.save();
    }

    // Parse JSON strings safely
    const parseJSON = (str) => {
      try {
        return str ? JSON.parse(str) : [];
      } catch {
        return [];
      }
    };

    let manuscriptUrl = null;
    let coverLetterUrl = null;

    if (req.files['manuscript']) {
      manuscriptUrl = await uploadToSupabase(req.files['manuscript'][0], 'manuscripts');
    }

    if (req.files['coverLetter']) {
      coverLetterUrl = await uploadToSupabase(req.files['coverLetter'][0], 'cover-letters');
    }

    const article = await Article.create({
      title,
      abstract,
      paperType: paperType || 'regular',
      authors: parseJSON(authors),
      keywords: parseJSON(keywords),
      suggestedReviewers: parseJSON(suggestedReviewers),
      opposedReviewers: parseJSON(opposedReviewers),
      hasFunding: hasFunding === 'true',
      funders: parseJSON(funders),
      wasConferenceAccepted: wasConferenceAccepted === 'true',
      conferenceName: conferenceName || '',
      content: content || '',
      submittedBy: req.user._id,
      manuscriptUrl,
      coverLetterUrl,
      status: 'submitted',
    });

    
    console.log('Article created:', article._id, 'by user:', req.user._id);
    res.status(201).json(article);
  } catch (error) {
    console.error('Article creation error:', error);
    res.status(400).json({ success: false, message: error.message });
  }
});

// @desc    Assign reviewer
// @route   PUT /api/articles/:id/assign
// @access  Private/Admin
router.put('/:id/assign', protect, admin, async (req, res) => {
    const { reviewerId } = req.body;
    try {
        const article = await Article.findById(req.params.id);

        if (article) {
            // Initialize array if undefined (backward compatibility)
            if (!article.reviewers) article.reviewers = [];

            // Check if already assigned
            const alreadyAssigned = article.reviewers.find(r => r.user && r.user.toString() === reviewerId.toString());
            if (alreadyAssigned) {
                 return res.status(400).json({ success: false, message: 'Reviewer already assigned' });
            }
            
            // Limit directly to 5
            if (article.reviewers.length >= 5) {
                return res.status(400).json({ success: false, message: 'Maximum 5 reviewers allowed' });
            }

            article.reviewers.push({ user: reviewerId, status: 'invited' });
            
            const updatedArticle = await article.save();

            // Create notification for reviewer
            try {
                await Notification.create({
                    title: 'New Review Invitation',
                    message: `You have been invited to review the manuscript: "${article.title}"`,
                    type: 'important',
                    recipient: reviewerId,
                    createdBy: req.user._id,
                    link: '/reviewer'
                });
            } catch (notifError) {
                console.error('Failed to create notification:', notifError);
                // Don't fail the whole request if notification fails
            }

            res.json(updatedArticle);
        } else {
            res.status(404).json({ success: false, message: 'Article not found' });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// @desc    Remove reviewer from article
// @route   DELETE /api/articles/:id/reviewers/:reviewerId
// @access  Private/Admin
router.delete('/:id/reviewers/:reviewerId', protect, admin, async (req, res) => {
    try {
        const article = await Article.findById(req.params.id);
        if (article) {
             // Remove the reviewer from the array
             article.reviewers = article.reviewers.filter(r => r.user.toString() !== req.params.reviewerId);
             await article.save();
             res.json({ success: true, message: 'Reviewer removed' });
        } else {
            res.status(404).json({ success: false, message: 'Article not found' });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// @desc    Accept or decline review invitation
// @route   PUT /api/articles/:id/respond-invitation
// @access  Private (Reviewer)
router.put('/:id/respond-invitation', protect, async (req, res) => {
    const { response } = req.body; // 'accepted' or 'declined'
    try {
        const article = await Article.findById(req.params.id);
        if (!article) {
            return res.status(404).json({ success: false, message: 'Article not found' });
        }

        const reviewerEntry = article.reviewers.find(r => r.user && r.user.toString() === req.user._id.toString());
        if (!reviewerEntry) {
            return res.status(401).json({ success: false, message: 'Invitation not found for your account' });
        }

        if (response === 'accepted') {
            reviewerEntry.status = 'accepted';
            article.status = 'under_review';
        } else if (response === 'declined') {
            reviewerEntry.status = 'declined';
        } else {
            return res.status(400).json({ success: false, message: 'Invalid response' });
        }

        await article.save();

        // Notify admins about the response
        try {
            await Notification.create({
                title: `Reviewer ${response.charAt(0).toUpperCase() + response.slice(1)}`,
                message: `Reviewer response for manuscript: "${article.title}". Decision: ${response}`,
                type: response === 'accepted' ? 'update' : 'warning',
                targetRoles: ['all'], // Admins check all notifications
                createdBy: req.user._id, // The reviewer who responded
                link: '/admin'
            });
        } catch (notifError) {
            console.error('Failed to create notification for admin:', notifError);
        }

        res.json({ success: true, message: `Invitation ${response}` });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// @desc    Update article status and comments
// @route   PUT /api/articles/:id
// @access  Private/Admin (or Reviewer for status/comments)
router.put('/:id', protect, async (req, res) => {
  const { 
    status, 
    reviewerComments,
    title,
    abstract,
    authors,
    articleNumber,
    issue,
    doi,
    publishedDate
  } = req.body;

  try {
    const article = await Article.findById(req.params.id);

    if (article) {
      // Check permission: Admin or Assigned Reviewer
      const isAdmin = req.user.role === 'admin';
      
      // Check if user is one of the reviewers
      const reviewerEntry = article.reviewers.find(r => r.user && r.user.toString() === req.user._id.toString());
      const isReviewer = !!reviewerEntry;

      if (!isAdmin && !isReviewer) {
          return res.status(401).json({ success: false, message: 'Not authorized' });
      }

      if (isAdmin) {
          // Admin can update global status and details
           if (status) article.status = status;
           if (reviewerComments !== undefined) article.reviewerComments = reviewerComments;
           if (title) article.title = title;
           if (abstract) article.abstract = abstract;
           if (authors) article.authors = authors;
           if (articleNumber) article.articleNumber = articleNumber;
           if (issue) article.issue = issue;
           if (doi !== undefined) article.doi = doi;
           if (publishedDate !== undefined) {
               article.publishedDate = publishedDate ? new Date(publishedDate) : null;
           }
           
      } else if (isReviewer) {
          // Reviewer updates THEIR specific entry
          // Mark reviewer as completed now that they've submitted
          reviewerEntry.status = 'completed';
          reviewerEntry.comments = reviewerComments || reviewerEntry.comments;
          reviewerEntry.decision = status; // Record their recommendation
          reviewerEntry.date = Date.now();
      }
      
      const updatedArticle = await article.save();
      res.json(updatedArticle);
    } else {
      res.status(404).json({ success: false, message: 'Article not found' });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// @desc    Delete article
// @route   DELETE /api/articles/:id
// @access  Private/Admin
router.delete('/:id', protect, admin, async (req, res) => {
    try {
        const article = await Article.findById(req.params.id);

        if (article) {
            await Article.deleteOne({ _id: req.params.id }); 
            res.json({ success: true, message: 'Article removed' });
        } else {
            res.status(404).json({ success: false, message: 'Article not found' });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// @desc    Update article DOI
// @route   PUT /api/articles/:id/doi
// @access  Private/Admin
router.put('/:id/doi', protect, admin, async (req, res) => {
  const { doi } = req.body;
  try {
    const article = await Article.findById(req.params.id);

    if (article) {
      article.doi = doi || `10.66153/jaeid.${new Date().getFullYear()}.${article.articleNumber || article._id.toString().slice(-4)}`;
      const updatedArticle = await article.save();
      // await clearCache(`article_${req.params.id}`);
      res.json(updatedArticle);
    } else {
      res.status(404).json({ success: false, message: 'Article not found' });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// @desc    Get CrossRef XML for an article
// @route   GET /api/articles/:id/crossref-xml
// @access  Private/Admin
router.get('/:id/crossref-xml', protect, admin, async (req, res) => {
  try {
    const article = await Article.findById(req.params.id);
    if (!article) {
      return res.status(404).json({ success: false, message: 'Article not found' });
    }

    // Parse issue details
    const volumeMatch = article.issue ? article.issue.match(/Vol (\d+)/i) : null;
    const issueMatch = article.issue ? article.issue.match(/Issue (\d+)/i) : null;
    const volume = volumeMatch ? volumeMatch[1] : '1';
    const issueNum = issueMatch ? issueMatch[1] : '1';

    // Parse publication dates
    const pubDate = article.publishedDate || article.createdAt || new Date();
    const pubYear = pubDate.getFullYear();
    const pubMonth = String(pubDate.getMonth() + 1).padStart(2, '0');
    const pubDay = String(pubDate.getDate()).padStart(2, '0');

    const timestamp = new Date().toISOString().replace(/[-T:.Z]/g, '').slice(0, 14) + '000';

    // Helper to escape XML special characters
    const escapeXml = (unsafe) => {
      if (unsafe === null || unsafe === undefined) return '';
      return unsafe.toString().replace(/[<>&'"]/g, (c) => {
        switch (c) {
          case '<': return '&lt;';
          case '>': return '&gt;';
          case '&': return '&amp;';
          case '\'': return '&apos;';
          case '"': return '&quot;';
          default: return c;
        }
      });
    };

    // Build contributors XML
    let contributorsXml = '';
    if (article.authors && article.authors.length > 0) {
      article.authors.forEach((author, index) => {
        const seq = index === 0 ? 'first' : 'additional';
        
        let givenName = '';
        let surname = '';
        let instName = '';
        let orcidVal = '';
        
        if (typeof author === 'string') {
          const parts = author.trim().split(/\s+/);
          if (parts.length > 1) {
            givenName = parts[0];
            surname = parts.slice(1).join(' ');
          } else {
            surname = parts[0] || '';
          }
        } else if (author && typeof author === 'object') {
          givenName = author.firstName || '';
          surname = author.lastName || '';
          instName = author.institution || '';
          orcidVal = author.orcid || '';
          
          if (!givenName && !surname && author.name) {
            const parts = author.name.trim().split(/\s+/);
            if (parts.length > 1) {
              givenName = parts[0];
              surname = parts.slice(1).join(' ');
            } else {
              surname = parts[0] || '';
            }
          }
        }

        contributorsXml += `
          <person_name contributor_role="author" sequence="${seq}" language="en">
            <given_name>${escapeXml(givenName)}</given_name>
            <surname>${escapeXml(surname)}</surname>
            ${instName ? `
            <affiliations>
              <institution>
                <institution_name>${escapeXml(instName)}</institution_name>
              </institution>
            </affiliations>` : ''}
            ${orcidVal ? `<orcid>${escapeXml(orcidVal)}</orcid>` : ''}
          </person_name>`;
      });
    }

    const doi = article.doi || `10.66153/jaeid.${pubYear}.${article.articleNumber || article._id.toString().slice(-4)}`;
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || 'https://www.jaeid.com';
    const apiUrl = process.env.NEXT_PUBLIC_API_URL || 'https://journal-site-server-1.onrender.com';
    const articleUrl = `${siteUrl}/article/${article._id}`;
    
    // Construct PDF url
    let pdfUrl = '';
    if (article.pdfUrl) {
      pdfUrl = article.pdfUrl.startsWith('http')
        ? article.pdfUrl
        : `${apiUrl}${article.pdfUrl.startsWith('/') ? '' : '/'}${article.pdfUrl}`;
    }

    const xml = `<?xml version="1.0" encoding="utf-8"?>
<doi_batch xmlns="http://www.crossref.org/schema/5.4.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:jats="http://www.ncbi.nlm.nih.gov/JATS1" xmlns:ai="http://www.crossref.org/AccessIndicators.xsd" version="5.4.0" xsi:schemaLocation="http://www.crossref.org/schema/5.4.0 https://www.crossref.org/schemas/crossref5.4.0.xsd">
  <head>
    <doi_batch_id>JAEID_${timestamp}</doi_batch_id>
    <timestamp>${timestamp}</timestamp>
    <depositor>
      <depositor_name>Trueline Publisher</depositor_name>
      <email_address>editor@jaeid.com</email_address>
    </depositor>
    <registrant>Trueline Publisher</registrant>
  </head>
  <body>
    <journal>
      <journal_metadata>
        <full_title>Journal of AI Enabled Innovation and Discovery</full_title>
        <abbrev_title>JAEID</abbrev_title>
        <issn media_type="electronic">2583-9942</issn>
      </journal_metadata>
      <journal_issue>
        <publication_date media_type="online">
          <month>${pubMonth}</month>
          <day>${pubDay}</day>
          <year>${pubYear}</year>
        </publication_date>
        <journal_volume>
          <volume>${volume}</volume>
        </journal_volume>
        <issue>${issueNum}</issue>
      </journal_issue>
      <journal_article publication_type="full_text" language="en">
        <titles>
          <title>${escapeXml(article.title)}</title>
        </titles>
        <contributors>${contributorsXml}
        </contributors>
        <jats:abstract xml:lang="en">
          <jats:p>${escapeXml(article.abstract)}</jats:p>
        </jats:abstract>
        <publication_date media_type="online">
          <month>${pubMonth}</month>
          <day>${pubDay}</day>
          <year>${pubYear}</year>
        </publication_date>
        ${article.articleNumber ? `
        <pages>
          <first_page>${article.articleNumber}</first_page>
          <last_page>${article.articleNumber}</last_page>
        </pages>` : ''}
        <ai:program name="AccessIndicators">
          <ai:license_ref>https://creativecommons.org/licenses/by/4.0</ai:license_ref>
        </ai:program>
        <doi_data>
          <doi>${escapeXml(doi)}</doi>
          <resource>${escapeXml(articleUrl)}</resource>
          ${pdfUrl ? `
          <collection property="crawler-based">
            <item crawler="iParadigms">
              <resource>${escapeXml(pdfUrl)}</resource>
            </item>
          </collection>
          <collection property="text-mining">
            <item>
              <resource mime_type="application/pdf">${escapeXml(pdfUrl)}</resource>
            </item>
          </collection>` : ''}
        </doi_data>
      </journal_article>
    </journal>
  </body>
</doi_batch>`;

    res.header('Content-Type', 'application/xml');
    res.header('Content-Disposition', `attachment; filename="jaeid-crossref-${article._id}.xml"`);
    res.send(xml);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// @desc    Update article Issue
// @route   PUT /api/articles/:id/issue
// @access  Private/Admin
router.put('/:id/issue', protect, admin, async (req, res) => {
  const { issue, articleNumber, publishedDate } = req.body;
  try {
    const article = await Article.findById(req.params.id);

    if (article) {
      article.issue = issue;
      article.status = 'published'; // Auto-publish
      if (articleNumber) {
          article.articleNumber = articleNumber;
      }
      if (publishedDate) {
          article.publishedDate = new Date(publishedDate);
      } else if (!article.publishedDate) {
          article.publishedDate = Date.now();
      }
      const updatedArticle = await article.save();
      // await clearCache(`article_${req.params.id}`);
      res.json(updatedArticle);
    } else {
      res.status(404).json({ success: false, message: 'Article not found' });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});



// @desc    Update article PDF URL
// @route   PUT /api/articles/:id/pdf
// @access  Private/Admin
router.put('/:id/pdf', protect, admin, async (req, res) => {
  const { pdfUrl } = req.body;
  try {
    const article = await Article.findById(req.params.id);

    if (article) {
      article.pdfUrl = pdfUrl;
      const updatedArticle = await article.save();
      // await clearCache(`article_${req.params.id}`);
      res.json(updatedArticle);
    } else {
      res.status(404).json({ success: false, message: 'Article not found' });
    }
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
